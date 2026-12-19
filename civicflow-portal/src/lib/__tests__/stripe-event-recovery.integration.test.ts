import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Faults 1 and 3, the parts added on top of the Stage 1 event ledger, against
 * a real database:
 *  - an event for a Stripe account we don't know, an organization that has
 *    been deleted, or the wrong mode (test or live) is kept for a person, not
 *    refused and lost, and records nothing;
 *  - an administrator can see such events, try one again now, or record what
 *    was done; a resolved event is never processed again;
 *  - events missed on each organization's own Stripe account are found, under
 *    that account only.
 *
 * Stripe is a stand-in that remembers which account each request was made
 * for. Signatures are real (Stripe's own test helper). All organizations and
 * people are made up; no money moves.
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";
const SECRET = "whsec_recovery_fixture";

const fake = vi.hoisted(() => ({
  events: [] as Array<Record<string, unknown> & { forAccount?: string | null }>,
  requests: [] as Array<{ call: string; account: string | null; id?: string }>,
  session: null as null | Record<string, unknown>,
  subscriptions: new Map<string, Record<string, unknown>>(),
}));

vi.mock("stripe", async () => {
  const actual = await vi.importActual<typeof import("stripe")>("stripe");
  class FakeStripe {
    static webhooks = actual.default.webhooks;
    static errors = actual.default.errors;
    webhooks = actual.default.webhooks;
    events = {
      retrieve: async (id: string, _params?: unknown, options?: { stripeAccount?: string }) => {
        fake.requests.push({ call: "events.retrieve", account: options?.stripeAccount ?? null, id });
        const found = fake.events.find((e) => e.id === id && (e.forAccount ?? null) === (options?.stripeAccount ?? null));
        if (!found) throw Object.assign(new Error("No such event"), { statusCode: 404 });
        const { forAccount: _f, ...event } = structuredClone(found);
        void _f;
        return event;
      },
      list: (params: { created: { gte: number; lte: number }; types: string[] }, options?: { stripeAccount?: string }) => {
        fake.requests.push({ call: "events.list", account: options?.stripeAccount ?? null });
        return (async function* () {
          for (const e of fake.events) {
            if ((e.forAccount ?? null) !== (options?.stripeAccount ?? null)) continue;
            if ((e.created as number) < params.created.gte || (e.created as number) > params.created.lte || !params.types.includes(e.type as string)) continue;
            const { forAccount: _f, ...event } = structuredClone(e);
            void _f;
            yield event;
          }
        })();
      },
    };
    subscriptions = {
      retrieve: async (id: string) => {
        const found = fake.subscriptions.get(id);
        if (!found) throw Object.assign(new Error("No such subscription"), { code: "resource_missing", statusCode: 404 });
        return structuredClone(found);
      },
    };
    checkout = { sessions: { list: async () => ({ data: [] }) } };
  }
  return { default: FakeStripe };
});
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
vi.mock("@/lib/env", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getServerEnv: () => ({ STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_CONNECT_WEBHOOK_SECRET: SECRET, STRIPE_TEST_SECRET_KEY: "sk_test_fixture" }),
}));
vi.mock("next-auth", async (original) => ({ ...(await original<object>()), getServerSession: async () => fake.session }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));

describe.skipIf(!RUN)("Stripe event recovery and review (faults 1 and 3)", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  let connectPOST: (request: Request) => Promise<Response>;
  let platformPOST: (request: Request) => Promise<Response>;
  const tag = `rcv${Date.now().toString(36)}`;
  let seq = 0;
  const HOUR_AGO = Math.floor(Date.now() / 1000) - 3600;
  let admin: { id: string };
  let staff: { id: string };

  const row = (stripeEventId: string) => prisma.stripeWebhookEvent.findUniqueOrThrow({ where: { stripeEventId } });
  const event = (type: string, object: unknown, extra: Record<string, unknown> = {}) => ({
    id: `evt_${tag}_${++seq}`,
    object: "event",
    type,
    created: HOUR_AGO + seq,
    data: { object },
    ...extra,
  });
  async function deliver(payload: object, to: "stripe" | "stripe-connect") {
    const body = JSON.stringify(payload);
    const header = Stripe.webhooks.generateTestHeaderString({ payload: body, secret: SECRET });
    return (to === "stripe" ? platformPOST : connectPOST)(new Request(`https://portal.test/api/webhooks/${to}`, { method: "POST", headers: { "stripe-signature": header }, body }));
  }
  const makeOrg = () => prisma.organization.create({ data: { slug: `${tag}-${++seq}`, name: `Recovery Example ${seq}`, primaryVertical: "COMMUNITY", plan: "free" } });
  async function connected(mode: "test" | "live" = "test") {
    const org = await makeOrg();
    const stripeAccountId = `acct_${tag}_${seq}`;
    await prisma.organizationStripeAccount.create({ data: { organizationId: org.id, stripeAccountId, accountMode: mode, detailsSubmitted: true, chargesEnabled: true } });
    return { org, stripeAccountId };
  }
  async function campaignPayment(organizationId: string, account: string, extra: Record<string, unknown> = {}) {
    const linkId = `link_${tag}_${++seq}`;
    await prisma.paymentLink.create({ data: { id: linkId, organizationId, slug: linkId, title: "Drive" } });
    return {
      linkId,
      payload: event(
        "checkout.session.completed",
        { id: `cs_${tag}_${seq}`, object: "checkout.session", mode: "payment", payment_status: "paid", amount_total: 2500, currency: "usd", metadata: { organizationId, paymentLinkId: linkId, paymentType: "campaign" } },
        { account, livemode: false, ...extra }
      ),
    };
  }
  const gifts = (organizationId: string) => prisma.contribution.count({ where: { organizationId } });

  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    ({ prisma } = await import("@/lib/prisma"));
    ({ POST: connectPOST } = await import("@/app/api/webhooks/stripe-connect/route"));
    ({ POST: platformPOST } = await import("@/app/api/webhooks/stripe/route"));
    admin = await prisma.user.create({ data: { email: `admin.${tag}@example.org`, passwordHash: "x" } });
    await prisma.platformAccess.create({ data: { userId: admin.id, role: "SUPER_ADMIN" } });
    staff = await prisma.user.create({ data: { email: `staff.${tag}@example.org`, passwordHash: "x" } });
  });
  beforeEach(() => {
    fake.events = [];
    fake.requests = [];
    fake.session = null;
  });
  afterAll(async () => {
    await prisma?.stripeWebhookEvent.deleteMany({ where: { stripeEventId: { startsWith: `evt_${tag}` } } });
    await prisma?.stripeProcessedEffect.deleteMany({ where: { stripeEventId: { startsWith: `evt_${tag}` } } });
    const ours = { organization: { slug: { startsWith: tag } } };
    await prisma?.contribution.deleteMany({ where: ours });
    await prisma?.paymentLink.deleteMany({ where: ours });
    await prisma?.recurringContributionSchedule.deleteMany({ where: ours });
    await prisma?.fund.deleteMany({ where: ours });
    await prisma?.organizationStripeAccount.deleteMany({ where: ours });
    await prisma?.auditEvent.deleteMany({ where: { actorId: { in: [admin?.id, staff?.id].filter(Boolean) as string[] } } });
    await prisma?.auditEvent.deleteMany({ where: ours });
    await prisma?.organization.deleteMany({ where: { slug: { startsWith: tag } } });
    await prisma?.platformAccess.deleteMany({ where: { userId: admin?.id } });
    await prisma?.user.deleteMany({ where: { email: { endsWith: `.${tag}@example.org` } } });
    await prisma?.$disconnect();
  });

  describe("kept for a person instead of lost", () => {
    it("an event from a Stripe account we don't know is kept, records nothing, and can be processed once the account is connected", async () => {
      const { retryStripeEventNow } = await import("@/lib/stripe-webhooks/review");
      const org = await makeOrg();
      const account = `acct_${tag}_late`;
      const { payload } = await campaignPayment(org.id, account);
      fake.events.push({ ...payload, forAccount: account });

      const response = await deliver(payload, "stripe-connect");
      expect(response.status).toBe(200); // not refused: Stripe would retry for three days, then drop it
      expect(await row(payload.id)).toMatchObject({ status: "NEEDS_REVIEW", organizationId: null });
      expect((await row(payload.id)).lastError).toMatch(/isn't connected/);
      expect(await gifts(org.id)).toBe(0);
      // A second copy changes nothing.
      expect((await deliver(payload, "stripe-connect")).status).toBe(200);

      // Still unknown: trying again keeps it on the list.
      expect(await retryStripeEventNow((await row(payload.id)).id, { userId: admin.id })).toMatchObject({ outcome: "unreadable", status: "NEEDS_REVIEW" });

      await prisma.organizationStripeAccount.create({ data: { organizationId: org.id, stripeAccountId: account, accountMode: "test", detailsSubmitted: true } });
      const result = await retryStripeEventNow((await row(payload.id)).id, { userId: admin.id });
      expect(result).toMatchObject({ outcome: "processed", status: "PROCESSED" });
      expect(fake.requests.filter((r) => r.call === "events.retrieve").every((r) => r.account === account)).toBe(true);
      expect(await gifts(org.id)).toBe(1);
      await expect(retryStripeEventNow((await row(payload.id)).id, { userId: admin.id })).rejects.toThrow(/already been processed/);
      expect(await gifts(org.id)).toBe(1);
    });

    it("a plan change for an organization that has been deleted goes to review, not to endless retries", async () => {
      const subscription = {
        id: `sub_${tag}_gone`, object: "subscription", status: "active", customer: `cus_${tag}_gone`,
        current_period_start: 1_790_000_000, current_period_end: 1_792_592_000, cancel_at_period_end: false,
        items: { data: [] }, metadata: { organizationId: `org_${tag}_deleted` },
      };
      // Stripe still has the subscription; the organization it names is gone.
      fake.subscriptions.set(subscription.id, subscription);
      const payload = event("customer.subscription.updated", subscription);
      const response = await deliver(payload, "stripe");
      expect(response.status).toBe(200);
      expect(await row(payload.id)).toMatchObject({ status: "NEEDS_REVIEW" });
      // An administrator can still record what was done about it.
      const { resolveStripeEvent } = await import("@/lib/stripe-webhooks/review");
      await resolveStripeEvent((await row(payload.id)).id, { userId: admin.id }, "Organization was deleted; subscription cancelled in Stripe by hand");
      expect((await row(payload.id)).resolvedAt).toBeInstanceOf(Date);
    });

    it("a test-mode event for an organization's live account records nothing and goes to review", async () => {
      const { org, stripeAccountId } = await connected("live");
      const { payload } = await campaignPayment(org.id, stripeAccountId, { livemode: false });
      expect((await deliver(payload, "stripe-connect")).status).toBe(200);
      expect(await row(payload.id)).toMatchObject({ status: "NEEDS_REVIEW", organizationId: org.id });
      expect((await row(payload.id)).lastError).toMatch(/mode/);
      expect(await gifts(org.id)).toBe(0);
    });
  });

  describe("what an administrator can do", () => {
    async function failedEvent() {
      const { org, stripeAccountId } = await connected();
      const { payload, linkId } = await campaignPayment(org.id, stripeAccountId);
      // At its maximum, so that counting the use fails: the event fails.
      await prisma.paymentLink.update({ where: { id: linkId }, data: { useCount: 2_147_483_647 } });
      fake.events.push({ ...payload, forAccount: stripeAccountId });
      expect((await deliver(payload, "stripe-connect")).status).toBe(500);
      expect((await row(payload.id)).status).toBe("FAILED");
      return { org, payload, linkId };
    }

    it("an event marked resolved is never processed again: not on Stripe's retry, not by the job, not by 'try again'", async () => {
      const { resolveStripeEvent, retryStripeEventNow } = await import("@/lib/stripe-webhooks/review");
      const { retryFailedStripeEvents } = await import("@/lib/stripe-webhooks/recovery");
      const { org, payload, linkId } = await failedEvent();
      const id = (await row(payload.id)).id;
      await expect(resolveStripeEvent(id, { userId: admin.id }, "done")).rejects.toMatchObject({ status: 400 });
      await resolveStripeEvent(id, { userId: admin.id }, "Gift recorded by hand from the bank statement");

      // The reason it failed has gone, but the event stays settled by hand.
      await prisma.paymentLink.update({ where: { id: linkId }, data: { useCount: 0 } });
      expect((await deliver(payload, "stripe-connect")).status).toBe(200);
      await prisma.$executeRaw`UPDATE "StripeWebhookEvent" SET "updatedAt" = now() - interval '1 day' WHERE "stripeEventId" = ${payload.id}`;
      // The job looks at every organization's failed events, so judge it by this
      // event alone: it must not even be read back from Stripe, let alone changed.
      const before = await row(payload.id);
      // A control: an unresolved failed event whose cause has gone, which the same run must take up.
      const control = await failedEvent();
      await prisma.paymentLink.update({ where: { id: control.linkId }, data: { useCount: 0 } });
      await prisma.$executeRaw`UPDATE "StripeWebhookEvent" SET "updatedAt" = now() - interval '1 day' WHERE "stripeEventId" = ${control.payload.id}`;
      fake.requests = [];
      await retryFailedStripeEvents(1000);
      expect(fake.requests.filter((r) => r.call === "events.retrieve" && r.id === control.payload.id)).toHaveLength(1);
      expect(await row(control.payload.id)).toMatchObject({ status: "PROCESSED" });
      expect(await gifts(control.org.id)).toBe(1);
      expect(fake.requests.filter((r) => r.call === "events.retrieve" && r.id === payload.id)).toEqual([]);
      expect(await row(payload.id)).toMatchObject({ status: "FAILED", attempts: before.attempts, updatedAt: before.updatedAt, resolvedByUserId: admin.id });
      await expect(retryStripeEventNow(id, { userId: admin.id })).rejects.toThrow(/marked resolved/);
      expect(await gifts(org.id)).toBe(0);
      expect(await row(payload.id)).toMatchObject({ status: "FAILED", resolvedByUserId: admin.id });

      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "stripe_event.resolve", resourceId: id } });
      expect(audit).toMatchObject({ actorId: admin.id, organizationId: org.id });
    });

    it("two administrators pressing 'try again' at once record the payment once", async () => {
      const { retryStripeEventNow } = await import("@/lib/stripe-webhooks/review");
      const { org, payload, linkId } = await failedEvent();
      await prisma.paymentLink.update({ where: { id: linkId }, data: { useCount: 0 } });
      const id = (await row(payload.id)).id;
      const results = await Promise.allSettled([retryStripeEventNow(id, { userId: admin.id }), retryStripeEventNow(id, { userId: admin.id })]);
      expect(results.some((r) => r.status === "fulfilled" && (r.value as { status: string }).status === "PROCESSED")).toBe(true);
      expect(await gifts(org.id)).toBe(1);
      expect((await row(payload.id)).status).toBe("PROCESSED");
      expect(await prisma.auditEvent.count({ where: { action: "stripe_event.retry", resourceId: id } })).toBeGreaterThanOrEqual(1);
    });

    it("an event still being processed can't be marked resolved until its attempt has stopped", async () => {
      const { resolveStripeEvent } = await import("@/lib/stripe-webhooks/review");
      const { payload } = await failedEvent();
      const id = (await row(payload.id)).id;
      await prisma.stripeWebhookEvent.update({ where: { id }, data: { status: "PROCESSING", leaseExpiresAt: new Date(Date.now() + 60_000) } });
      await expect(resolveStripeEvent(id, { userId: admin.id }, "Refunded by hand in the Stripe dashboard")).rejects.toThrow(/being processed/);
      expect((await row(payload.id)).resolvedAt).toBeNull();
      await prisma.stripeWebhookEvent.update({ where: { id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } });
      await resolveStripeEvent(id, { userId: admin.id }, "Refunded by hand in the Stripe dashboard");
      expect((await row(payload.id)).resolvedByUserId).toBe(admin.id);
    });

    it("two events for the same paid gift processed at the same moment record it once (a stalled attempt and its retry)", async () => {
      const { org, stripeAccountId } = await connected();
      const fund = await prisma.fund.create({ data: { organizationId: org.id, name: "General" } });
      const session = {
        id: `cs_${tag}_${++seq}`, object: "checkout.session", mode: "payment", payment_status: "paid", amount_total: 4000, currency: "usd",
        payment_intent: `pi_${tag}_${seq}`, metadata: { organizationId: org.id, paymentType: "giving", givingFundId: fund.id },
      };
      // Two different event ids (a redelivered copy, the job's recovered copy) for one session.
      const copies = [0, 1, 2].map(() => event("checkout.session.completed", session, { account: stripeAccountId, livemode: false }));
      const results = await Promise.all(copies.map((copy) => deliver(copy, "stripe-connect")));
      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(await gifts(org.id)).toBe(1);
    });

    it("the page's actions are for platform super-administrators only, and the list shows the reason", async () => {
      const { GET, POST } = await import("@/app/api/admin/platform/stripe-events/route");
      const { payload } = await failedEvent();
      const id = (await row(payload.id)).id;
      const call = (body: object) => POST(new Request("https://portal.test/api/admin/platform/stripe-events", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));

      fake.session = null;
      expect((await call({ action: "resolve", id, note: "nothing to see here at all" })).status).toBe(403);
      fake.session = { userId: staff.id, userEmail: "staff@example.org" };
      expect((await call({ action: "retry", id })).status).toBe(403);
      expect((await GET(new Request("https://portal.test/api/admin/platform/stripe-events"))).status).toBe(403);
      expect((await row(payload.id)).resolvedAt).toBeNull();

      fake.session = { userId: admin.id, userEmail: "admin@example.org" };
      const list = await (await GET(new Request("https://portal.test/api/admin/platform/stripe-events?filter=failed"))).json();
      const listed = list.rows.find((r: { stripeEventId: string }) => r.stripeEventId === payload.id);
      expect(listed).toMatchObject({ status: "FAILED", type: "checkout.session.completed" });
      expect(listed.lastError).toBeTruthy();
      // The list never carries the event's payload (amounts, names, e-mails).
      expect(JSON.stringify(listed)).not.toMatch(/2500|Drive|example\.org/);
      expect((await call({ action: "resolve", id, note: "Checked in Stripe: refunded to the payer by hand" })).status).toBe(200);
    });
  });

  describe("recurring gifts on organizations' own accounts", () => {
    it("a message from one organization's account never changes another organization's recurring gift", async () => {
      const a = await connected();
      const b = await connected();
      const fund = await prisma.fund.create({ data: { organizationId: b.org.id, name: "General" } });
      const donor = await prisma.user.create({ data: { email: `donor.${tag}@example.org`, passwordHash: "x" } });
      const schedule = await prisma.recurringContributionSchedule.create({
        data: { organizationId: b.org.id, contributorUserId: donor.id, fundId: fund.id, amount: 25, frequency: "MONTHLY", status: "ACTIVE", providerSubscriptionId: `sub_${tag}_b`, stripeConnectedAccountId: b.stripeAccountId, providerAccountContext: "CONNECTED_ACCOUNT_PAYMENT" },
      });
      const sub = { id: `sub_${tag}_b`, object: "subscription", status: "canceled", cancel_at_period_end: false, metadata: { paymentType: "giving-recurring" } };
      const deleted = event("customer.subscription.deleted", sub, { account: a.stripeAccountId, livemode: false });
      expect((await deliver(deleted, "stripe-connect")).status).toBe(200);
      const paid = event("invoice.paid", { id: `in_${tag}_b`, object: "invoice", subscription: sub.id, amount_paid: 2500, currency: "usd", billing_reason: "subscription_cycle", lines: { data: [] } }, { account: a.stripeAccountId, livemode: false });
      expect((await deliver(paid, "stripe-connect")).status).toBe(200);
      expect(await prisma.recurringContributionSchedule.findUniqueOrThrow({ where: { id: schedule.id } })).toMatchObject({ status: "ACTIVE" });
      expect(await gifts(b.org.id)).toBe(0);
      expect((await row(deleted.id)).status).toBe("NEEDS_REVIEW");
      expect((await row(paid.id)).status).toBe("NEEDS_REVIEW");
    });
  });

  describe("events missed on organizations' own Stripe accounts", () => {
    it("are found under each account and processed for that organization only, once", async () => {
      const { recoverMissedConnectEvents } = await import("@/lib/stripe-webhooks/recovery");
      const a = await connected();
      const b = await connected();
      const forA = await campaignPayment(a.org.id, a.stripeAccountId);
      const forB = await campaignPayment(b.org.id, b.stripeAccountId);
      // An event listed under A's account that names B's account is not used.
      const stray = await campaignPayment(b.org.id, b.stripeAccountId);
      fake.events.push({ ...forA.payload, forAccount: a.stripeAccountId }, { ...forB.payload, forAccount: b.stripeAccountId }, { ...stray.payload, forAccount: a.stripeAccountId });

      const first = await recoverMissedConnectEvents();
      expect(first.recovered).toBeGreaterThanOrEqual(2);
      expect(await gifts(a.org.id)).toBe(1);
      expect(await gifts(b.org.id)).toBe(1);
      expect(await prisma.stripeWebhookEvent.count({ where: { stripeEventId: stray.payload.id } })).toBe(0);
      // Each account was listed under its own account header.
      const listed = fake.requests.filter((r) => r.call === "events.list").map((r) => r.account);
      expect(listed).toEqual(expect.arrayContaining([a.stripeAccountId, b.stripeAccountId]));
      expect(listed).not.toContain(null);

      const again = await recoverMissedConnectEvents();
      expect(await gifts(a.org.id)).toBe(1);
      expect(await gifts(b.org.id)).toBe(1);
      expect(again.failed).toBe(0);
      expect(await row(forA.payload.id)).toMatchObject({ status: "PROCESSED", organizationId: a.org.id, source: "connect" });
    });
  });
});
