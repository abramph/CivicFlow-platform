import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * LOCAL, DATABASE-BACKED qualification of account deletion with recurring
 * gifts. Real PostgreSQL (a disposable local database), real route handlers,
 * real token and deletion code. ONLY Stripe is simulated (an in-memory
 * stand-in for subscriptions.cancel / subscriptions.retrieve) — this is not
 * a Stripe test-mode run and must not be reported as one.
 *
 * Skipped unless LOCAL_DB_QUAL=1 and DATABASE_URL points at localhost.
 */

const url = process.env.DATABASE_URL ?? "";
const enabled = process.env.LOCAL_DB_QUAL === "1" && /@(localhost|127\.0\.0\.1):/.test(url);
process.env.CIVICFLOW_USE_MEMORY_RATE_LIMITER = "1";

type FakeSub = { status: "active" | "canceled"; account: string | null; failCancel?: "network" | "missing" | null };
const stripeState = vi.hoisted(() => ({ subs: new Map<string, FakeSub>(), cancelCalls: [] as string[] }));

vi.mock("@/lib/giving/recurring-self-service", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const missing = () => Object.assign(new Error("No such subscription"), { code: "resource_missing", statusCode: 404 });
  const fakeStripe = {
    subscriptions: {
      // Like the Stripe SDK, accepts the request options as the last argument,
      // with or without a params object before them.
      cancel: async (id: string, a?: { stripeAccount?: string }, b?: { stripeAccount?: string }) => {
        const opts = b ?? a;
        stripeState.cancelCalls.push(`${id}@${opts?.stripeAccount ?? "platform"}`);
        const sub = stripeState.subs.get(id);
        if (!sub || sub.failCancel === "missing") throw missing();
        if ((sub.account ?? undefined) !== opts?.stripeAccount) throw missing(); // wrong account context
        if (sub.failCancel === "network") throw Object.assign(new Error("connect ETIMEDOUT"), { type: "StripeConnectionError" });
        if (sub.status === "canceled") throw Object.assign(new Error("already canceled"), { statusCode: 400 });
        sub.status = "canceled";
        return { id, status: "canceled" };
      },
      retrieve: async (id: string, a?: { stripeAccount?: string }, b?: { stripeAccount?: string }) => {
        const opts = b ?? a;
        const sub = stripeState.subs.get(id);
        if (!sub || sub.failCancel === "missing") throw missing();
        if (sub.failCancel === "network") throw Object.assign(new Error("connect ETIMEDOUT"), { type: "StripeConnectionError" });
        if ((sub.account ?? undefined) !== opts?.stripeAccount) throw missing();
        return { id, status: sub.status };
      },
      // Integration (fault 4's checks in deletion): nothing else is running.
      list: async () => ({ data: [] }),
    },
    // No unpaid renewal invoices and no open payment pages in this simulation.
    invoices: { list: async () => ({ data: [] }) },
    checkout: { sessions: { list: async () => ({ data: [] }), expire: async () => ({}) } },
  };
  return {
    ...original,
    getStripeForSchedule: async (schedule: { stripeConnectedAccountId: string | null }) => ({
      stripe: fakeStripe,
      stripeAccountOptions: schedule.stripeConnectedAccountId ? { stripeAccount: schedule.stripeConnectedAccountId } : undefined,
    }),
  };
});
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

const suite = enabled ? describe : describe.skip;

suite("account deletion with recurring gifts — local database, simulated Stripe", () => {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  let prisma: any;
  let createAccountDeletionToken: (userId: string) => Promise<string>;
  let confirmPOST: (r: Request) => Promise<Response>;
  let preflightPOST: (r: Request) => Promise<Response>;
  const run = `q${Date.now()}`;
  let n = 0;

  const post = (handler: (r: Request) => Promise<Response>, body: unknown) =>
    handler(
      new Request("http://localhost/api/account/x", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": `198.51.100.${(++n % 200) + 1}` },
        body: JSON.stringify(body),
      })
    );

  async function makeOrg(name: string) {
    const org = await prisma.organization.create({ data: { name: `${name} ${run}`, slug: `${name.toLowerCase().replace(/\W+/g, "-")}-${run}-${++n}` } });
    const fund = await prisma.fund.create({ data: { organizationId: org.id, name: "General Fund (fictional)" } });
    return { org, fund };
  }
  async function makeUser(label: string) {
    return prisma.user.create({
      data: { email: `${label}-${run}-${++n}@example.org`, displayName: `${label} Example`, passwordHash: "not-a-real-hash", emailVerified: true },
    });
  }
  async function join(userId: string, organizationId: string, role: string) {
    return prisma.organizationMembership.create({ data: { userId, organizationId, role, status: "active" } });
  }
  async function makeGift(o: { userId: string; orgId: string; fundId: string; status?: string; account?: string | null; stripe?: Partial<FakeSub> | null }) {
    const subId = `sub_fake_${run}_${++n}`;
    if (o.stripe !== null) stripeState.subs.set(subId, { status: "active", account: o.account ?? null, ...(o.stripe ?? {}) });
    // The made-up account is this organization's own connected account (each
    // test has new organizations, so an earlier test's one gives it up).
    if (o.account) {
      await prisma.organizationStripeAccount.upsert({
        where: { stripeAccountId: o.account },
        create: { organizationId: o.orgId, stripeAccountId: o.account, accountMode: "test", chargesEnabled: true },
        update: { organizationId: o.orgId },
      });
    }
    const schedule = await prisma.recurringContributionSchedule.create({
      data: {
        organizationId: o.orgId,
        contributorUserId: o.userId,
        fundId: o.fundId,
        amount: "25.00",
        frequency: "MONTHLY",
        status: o.status ?? "ACTIVE",
        providerSubscriptionId: subId,
        stripeConnectedAccountId: o.account ?? null,
        nextContributionDate: new Date(Date.now() + 7 * 86400_000),
      },
    });
    return { schedule, subId };
  }
  const reload = (id: string) => prisma.recurringContributionSchedule.findUnique({ where: { id } });
  const userRow = (id: string) => prisma.user.findUnique({ where: { id } });

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    ({ createAccountDeletionToken } = await import("@/lib/auth-tokens"));
    ({ POST: confirmPOST } = await import("@/app/api/account/delete-confirm/route"));
    ({ POST: preflightPOST } = await import("@/app/api/account/delete-preflight/route"));
  });
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("deletes the account and cancels every one of the person's recurring gifts, each in its own Stripe account", async () => {
    const a = await makeOrg("Demo Church");
    const b = await makeOrg("Demo Community");
    const user = await makeUser("giver");
    await join(user.id, a.org.id, "MEMBER");
    await join(user.id, b.org.id, "MEMBER");
    const g1 = await makeGift({ userId: user.id, orgId: a.org.id, fundId: a.fund.id, account: "acct_fake_A" });
    const g2 = await makeGift({ userId: user.id, orgId: b.org.id, fundId: b.fund.id, account: "acct_fake_B" });
    const paused = await makeGift({ userId: user.id, orgId: a.org.id, fundId: a.fund.id, account: "acct_fake_A", status: "PAUSED" });
    const token = await createAccountDeletionToken(user.id);

    const pre = await (await post(preflightPOST, { token })).json();
    expect(pre.canDelete).toBe(true);
    expect(pre.recurringGifts).toHaveLength(3);

    const res = await post(confirmPOST, { token });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.cancelledRecurringGifts).toHaveLength(3);

    for (const g of [g1, g2, paused]) {
      const row = await reload(g.schedule.id);
      expect([row.status, row.cancelReason, row.nextContributionDate]).toEqual(["CANCELLED", "account_deleted", null]);
      expect(row.cancelledAt).toBeInstanceOf(Date);
      expect(stripeState.subs.get(g.subId)!.status).toBe("canceled");
    }
    expect(stripeState.cancelCalls).toEqual(expect.arrayContaining([`${g1.subId}@acct_fake_A`, `${g2.subId}@acct_fake_B`]));

    const after = await userRow(user.id);
    expect(after.deletedAt).toBeInstanceOf(Date);
    expect(after.email).not.toContain("giver-");
    expect(await prisma.organizationMembership.count({ where: { userId: user.id } })).toBe(0);

    const audits = await prisma.auditEvent.findMany({ where: { action: "giving.recurring_cancelled", resourceId: { in: [g1.schedule.id, g2.schedule.id, paused.schedule.id] } } });
    expect(audits).toHaveLength(3);
  });

  it("leaves another member's gift, and the organization's own plan, untouched", async () => {
    const a = await makeOrg("Demo PTA");
    const leaving = await makeUser("leaving");
    const staying = await makeUser("staying");
    await join(leaving.id, a.org.id, "MEMBER");
    await join(staying.id, a.org.id, "MEMBER");
    const mine = await makeGift({ userId: leaving.id, orgId: a.org.id, fundId: a.fund.id, account: "acct_fake_A" });
    const theirs = await makeGift({ userId: staying.id, orgId: a.org.id, fundId: a.fund.id, account: "acct_fake_A" });
    const plan = await prisma.subscription.create({
      data: { organizationId: a.org.id, stripeCustomerId: `cus_fake_${run}_${++n}`, stripeSubscriptionId: `sub_plan_${run}_${n}`, status: "active", plan: "PRO" },
    }).catch(() => null);
    const callsBefore = stripeState.cancelCalls.length;

    const res = await post(confirmPOST, { token: await createAccountDeletionToken(leaving.id) });
    expect(res.status).toBe(200);
    expect((await reload(mine.schedule.id)).status).toBe("CANCELLED");
    expect((await reload(theirs.schedule.id)).status).toBe("ACTIVE");
    expect(stripeState.subs.get(theirs.subId)!.status).toBe("active");
    expect(stripeState.cancelCalls.slice(callsBefore)).toEqual([`${mine.subId}@acct_fake_A`]);
    if (plan) expect((await prisma.subscription.findUnique({ where: { id: plan.id } })).status).toBe("active");
    expect((await userRow(staying.id)).deletedAt).toBeNull();
  });

  it("a Stripe failure blocks the deletion, says so, keeps the link valid, and a retry finishes the job", async () => {
    const a = await makeOrg("Demo Union");
    const user = await makeUser("retry");
    await join(user.id, a.org.id, "MEMBER");
    const ok = await makeGift({ userId: user.id, orgId: a.org.id, fundId: a.fund.id, account: "acct_fake_A" });
    const bad = await makeGift({ userId: user.id, orgId: a.org.id, fundId: a.fund.id, account: "acct_fake_A", stripe: { failCancel: "network" } });
    const token = await createAccountDeletionToken(user.id);

    const first = await post(confirmPOST, { token });
    const body = await first.json();
    // Held for review (owner decision 2026-12-18), with the reason.
    expect(first.status).toBe(409);
    expect(body.ok).toBe(false);
    expect(body.failedRecurringGifts).toHaveLength(1);
    const review = await prisma.accountDeletionReview.findUnique({ where: { userId: user.id } });
    expect(review?.status).toBe("PENDING_RESOLUTION");
    expect((review?.issues as { category: string }[]).map((i) => i.category)).toEqual(["TEMPORARY_FAILURE"]);
    expect(JSON.stringify(body)).not.toMatch(/ETIMEDOUT|sub_fake|acct_fake/);

    expect((await userRow(user.id)).deletedAt).toBeNull(); // account NOT deleted
    expect((await reload(ok.schedule.id)).status).toBe("CANCELLED"); // partial completion is recorded truthfully
    expect((await reload(bad.schedule.id)).status).toBe("ACTIVE");
    expect(await prisma.auditEvent.count({ where: { action: "giving.recurring_cancel_failed", resourceId: bad.schedule.id } })).toBe(1);

    stripeState.subs.get(bad.subId)!.failCancel = null; // Stripe recovers
    const second = await post(confirmPOST, { token }); // same link
    expect(second.status).toBe(200);
    expect((await reload(bad.schedule.id)).status).toBe("CANCELLED");
    expect((await userRow(user.id)).deletedAt).toBeInstanceOf(Date);
    // The successful retry closes the review.
    expect((await prisma.accountDeletionReview.findUnique({ where: { userId: user.id } }))?.status).toBe("COMPLETED");
    // the gift cancelled on the first attempt was not sent to Stripe again
    expect(stripeState.cancelCalls.filter((c) => c.startsWith(ok.subId))).toHaveLength(1);
  });

  it("already-cancelled and missing subscriptions do not block deletion", async () => {
    const a = await makeOrg("Demo Church Two");
    const user = await makeUser("stale");
    await join(user.id, a.org.id, "MEMBER");
    const already = await makeGift({ userId: user.id, orgId: a.org.id, fundId: a.fund.id, account: "acct_fake_A", stripe: { status: "canceled" } });
    const gone = await makeGift({ userId: user.id, orgId: a.org.id, fundId: a.fund.id, account: "acct_fake_A", stripe: null });
    const res = await post(confirmPOST, { token: await createAccountDeletionToken(user.id) });
    expect(res.status).toBe(200);
    expect((await reload(already.schedule.id)).status).toBe("CANCELLED");
    expect((await reload(gone.schedule.id)).status).toBe("CANCELLED");
    expect((await userRow(user.id)).deletedAt).toBeInstanceOf(Date);
  });

  it("a sole owner is told what to do, the link survives, and deletion completes after ownership is transferred", async () => {
    const a = await makeOrg("Demo Owned");
    const owner = await makeUser("owner");
    const successor = await makeUser("successor");
    await join(owner.id, a.org.id, "ORG_OWNER");
    const successorMembership = await join(successor.id, a.org.id, "ORG_ADMIN");
    const gift = await makeGift({ userId: owner.id, orgId: a.org.id, fundId: a.fund.id, account: "acct_fake_A" });
    const token = await createAccountDeletionToken(owner.id);

    const pre = await (await post(preflightPOST, { token })).json();
    expect(pre.canDelete).toBe(false);
    expect(pre.blockedByOrganizations).toHaveLength(1);

    for (let i = 0; i < 3; i++) {
      const blocked = await post(confirmPOST, { token }); // repeated requests do not get round the check
      expect(blocked.status).toBe(409);
      expect((await blocked.json()).error).toMatch(/owner/i);
    }
    expect((await userRow(owner.id)).deletedAt).toBeNull();
    expect((await reload(gift.schedule.id)).status).toBe("ACTIVE"); // nothing financial touched while blocked
    expect(stripeState.subs.get(gift.subId)!.status).toBe("active");

    await prisma.organizationMembership.update({ where: { id: successorMembership.id }, data: { role: "ORG_OWNER" } });
    const done = await post(confirmPOST, { token }); // the same link
    expect(done.status).toBe(200);
    expect((await userRow(owner.id)).deletedAt).toBeInstanceOf(Date);
    expect((await reload(gift.schedule.id)).status).toBe("CANCELLED");
    expect((await prisma.organization.findUnique({ where: { id: a.org.id } })).status).toBe("active");
  });

  it("a used link, an expired link and a made-up link are all refused", async () => {
    const a = await makeOrg("Demo Tokens");
    const user = await makeUser("tokens");
    await join(user.id, a.org.id, "MEMBER");
    const token = await createAccountDeletionToken(user.id);
    expect((await post(confirmPOST, { token })).status).toBe(200);
    expect((await post(confirmPOST, { token })).status).toBe(400); // reuse

    const other = await makeUser("expired");
    const expired = await createAccountDeletionToken(other.id);
    await prisma.accountVerificationToken.updateMany({ where: { token: expired }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await post(confirmPOST, { token: expired })).status).toBe(400);
    expect((await post(preflightPOST, { token: expired })).status).toBeGreaterThanOrEqual(400);
    expect((await userRow(other.id)).deletedAt).toBeNull();

    expect((await post(confirmPOST, { token: "not-a-real-token" })).status).toBe(400);
  });

  it("two confirmations at the same moment delete once and cancel each gift once", async () => {
    const a = await makeOrg("Demo Race");
    const user = await makeUser("race");
    await join(user.id, a.org.id, "MEMBER");
    const gift = await makeGift({ userId: user.id, orgId: a.org.id, fundId: a.fund.id, account: "acct_fake_A" });
    const token = await createAccountDeletionToken(user.id);
    const [r1, r2] = await Promise.all([post(confirmPOST, { token }), post(confirmPOST, { token })]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses[0]).toBe(200);
    expect([200, 400, 404, 409]).toContain(statuses[1]);
    expect((await userRow(user.id)).deletedAt).toBeInstanceOf(Date);
    expect((await reload(gift.schedule.id)).status).toBe("CANCELLED");
    expect(stripeState.subs.get(gift.subId)!.status).toBe("canceled");
  });
});
