import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Gift refunds against a real database, with a stand-in for Stripe that
 * remembers refunds and idempotency keys: money goes back once per intended
 * refund, a refund the bank rejects later stops counting, and one that is
 * pending counts once it succeeds.
 *
 *   DATABASE_URL="postgresql://…/<local test db>" HOA_RUN_DB_INTEGRATION_TEST=1 \
 *   npx vitest run src/lib/__tests__/gift-refund-safety.integration.test.ts
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";
const SECRET = "whsec_gift_refund_fixture";

type FakeRefund = { id: string; amount: number; status: string; payment_intent: string; metadata: Record<string, string> };
const fake = vi.hoisted(() => ({
  made: [] as FakeRefund[],
  byKey: new Map<string, FakeRefund>(),
  status: "succeeded",
  answer: "ok" as "ok" | "lost" | "lost, and not made" | "refused",
  listFails: false,
  during: null as null | ((refund: FakeRefund) => Promise<unknown>),
  hold: null as null | Promise<void>,
}));
vi.mock("stripe", async () => {
  const actual = await vi.importActual<typeof import("stripe")>("stripe");
  let n = 0;
  class FakeStripe {
    static webhooks = actual.default.webhooks;
    static errors = actual.default.errors;
    webhooks = actual.default.webhooks;
    refunds = {
      create: async (params: { payment_intent: string; amount: number; metadata: Record<string, string> }, options?: { idempotencyKey?: string }) => {
        await fake.hold;
        if (fake.answer === "refused") throw Object.assign(new Error("Insufficient funds"), { statusCode: 400 });
        if (fake.answer === "lost, and not made") throw new Error("connection reset");
        const key = options?.idempotencyKey;
        const refund = (key && fake.byKey.get(key)) || { id: `re_${Date.now()}_${++n}`, status: fake.status, ...params };
        if (!fake.made.includes(refund)) fake.made.push(refund);
        if (key) fake.byKey.set(key, refund);
        await fake.during?.(refund);
        if (fake.answer === "lost") throw new Error("connection reset");
        return { ...refund };
      },
      list: async ({ payment_intent }: { payment_intent: string }) => {
        if (fake.listFails) throw new Error("connection reset");
        return { data: fake.made.filter((r) => r.payment_intent === payment_intent).map((r) => ({ ...r })), has_more: false };
      },
    };
    charges = {
      retrieve: async (id: string) => ({ id, refunds: { data: fake.made.filter((r) => `ch_${r.payment_intent}` === id).map((r) => ({ ...r })) } }),
    };
  }
  return { default: FakeStripe };
});
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
vi.mock("@/lib/env", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getServerEnv: () => ({ STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_CONNECT_WEBHOOK_SECRET: SECRET, STRIPE_TEST_SECRET_KEY: "sk_test_fixture" }),
}));
const signedIn = vi.hoisted(() => ({ organizationId: "", userId: "" }));
vi.mock("@/lib/auth-guards", async (original) => ({
  ...(await original<object>()),
  requirePermission: async () => ({ organizationId: signedIn.organizationId, session: { userId: signedIn.userId, userEmail: "staff@example.test" }, can: () => true, role: "ORG_ADMIN" }),
}));

/** Asks several times at once, and keeps the first one waiting at Stripe until all the others have been answered: no luck with timing needed. */
async function atOnce<T>(asks: (() => Promise<T>)[]): Promise<T[]> {
  let release = () => {};
  fake.hold = new Promise<void>((resolve) => (release = resolve));
  let left = asks.length - 1;
  try {
    return await Promise.all(asks.map(async (ask) => {
      const answer = await ask();
      if (--left <= 0) release();
      return answer;
    }));
  } finally {
    release();
    fake.hold = null;
  }
}

describe.skipIf(!RUN)("gift refunds — real database", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  let refundPOST: (request: Request, context: { params: Promise<{ contributionId: string }> }) => Promise<Response>;
  let connectPOST: (request: Request) => Promise<Response>;
  let platformPOST: (request: Request) => Promise<Response>;
  const tag = `grs${Date.now().toString(36)}`;
  let org: string;
  let fund: string;
  let user: string;
  const account = `acct_${tag}`;
  let seq = 0;

  beforeAll(async () => {
    for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
    ({ prisma } = await import("@/lib/prisma"));
    // Test accounts import Stripe anew for every request, and when that happens
    // several times at once Vitest can hand out the real one instead of the
    // stand-in. Live accounts share the one lib/stripe.ts holds: load it now.
    process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
    await import("@/lib/stripe");
    ({ POST: refundPOST } = await import("@/app/api/giving/contributions/[contributionId]/refund/route"));
    ({ POST: connectPOST } = await import("@/app/api/webhooks/stripe-connect/route"));
    ({ POST: platformPOST } = await import("@/app/api/webhooks/stripe/route"));
    org = (await prisma.organization.create({ data: { slug: tag, name: "Fictional Church", primaryVertical: "CHURCH", billingExempt: true } })).id;
    await prisma.orgSettings.create({ data: { organizationId: org, contributionsEnabled: true } });
    await prisma.organizationStripeAccount.create({ data: { organizationId: org, stripeAccountId: account, accountMode: "live", chargesEnabled: true } });
    fund = (await prisma.fund.create({ data: { organizationId: org, name: "General" } })).id;
    user = (await prisma.user.create({ data: { email: `${tag}@example.test`, passwordHash: "x" } })).id;
    Object.assign(signedIn, { organizationId: org, userId: user });
  });
  beforeEach(() => {
    fake.made.length = 0;
    fake.byKey.clear();
    Object.assign(fake, { status: "succeeded", answer: "ok", listFails: false, during: null });
  });
  afterAll(() => prisma?.$disconnect());

  const gift = (over: object = {}) =>
    prisma.contribution.create({
      data: {
        organizationId: org,
        fundId: fund,
        amount: 100,
        totalChargedAmount: 100,
        contributionDate: new Date(),
        paymentMethod: "STRIPE",
        providerPaymentIntentId: `pi_${tag}_${++seq}`,
        stripeConnectedAccountId: account,
        providerAccountContext: "CONNECTED_ACCOUNT_PAYMENT",
        ...over,
      },
    });
  type Gift = Awaited<ReturnType<typeof gift>>;
  async function press(g: Gift, body: object) {
    const res = await refundPOST(
      new Request("https://portal.test/x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "Fictional reason", ...body }) }),
      { params: Promise.resolve({ contributionId: g.id }) }
    );
    return { status: res.status, body: await res.json() };
  }
  async function notice(type: string, object: object, to: "connect" | "platform" = "connect") {
    const payload = JSON.stringify({ id: `evt_${tag}_${++seq}`, type, livemode: true, created: Math.floor(Date.now() / 1000), ...(to === "connect" ? { account } : {}), data: { object } });
    const res = await (to === "connect" ? connectPOST : platformPOST)(
      new Request("https://portal.test/x", { method: "POST", headers: { "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET }) }, body: payload })
    );
    expect(res.status).toBe(200);
  }
  const updated = (refund: FakeRefund, status: string, type = "refund.updated") => notice(type, { ...refund, object: "refund", status });
  const refunded = async (g: Gift) => Number((await prisma.contribution.findUniqueOrThrow({ where: { id: g.id } })).refundedAmount ?? 0);
  const rows = (g: Gift) => prisma.contributionRefundEvent.findMany({ where: { contributionId: g.id }, orderBy: { createdAt: "asc" } });
  const audits = (g: Gift, action: string) => prisma.auditEvent.findMany({ where: { organizationId: org, resourceId: g.id, action } });
  const requestKey = () => `key-${tag}-${++seq}`;
  /** As if this refund was asked for that long ago. */
  const age = (g: Gift, minutes: number) =>
    prisma.contributionRefundEvent.updateMany({ where: { contributionId: g.id }, data: { createdAt: new Date(Date.now() - minutes * 60_000) } });

  describe("one press, one refund", () => {
    it.each([
      ["with a request key", true],
      ["without one", false],
    ])("pressed five times at once, %s", async (_name, keyed) => {
      const g = await gift();
      const body = { amount: 20, ...(keyed ? { requestKey: requestKey() } : {}) };
      const answers = await atOnce(Array.from({ length: 5 }, () => () => press(g, body)));
      expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
      expect(answers.filter((a) => a.status === 409)).toHaveLength(4);
      expect(fake.made).toHaveLength(1);
      expect(await refunded(g)).toBe(20);
    });

    it("the same key again gives the first answer and sends nothing", async () => {
      const g = await gift();
      const body = { amount: 20, requestKey: requestKey() };
      const first = await press(g, body);
      expect(await press(g, body)).toEqual(first);
      expect((await press(g, { ...body, amount: 30 })).status).toBe(409);
      expect(fake.made).toHaveLength(1);
      expect(await refunded(g)).toBe(20);
    });

    it("the same key with no amount (all that is left) repeats nothing either", async () => {
      const g = await gift();
      await press(g, { amount: 60, requestKey: requestKey() });
      const body = { requestKey: requestKey() };
      expect((await press(g, body)).status).toBe(200);
      expect((await press(g, body)).status).toBe(200);
      expect(fake.made.map((r) => r.amount)).toEqual([6000, 4000]);
      expect(await refunded(g)).toBe(100);
    });

    it("without a key, the same amount again within the hour is refused; later, or with a key, it is a second refund", async () => {
      const g = await gift();
      expect((await press(g, { amount: 20 })).status).toBe(200);
      expect((await press(g, { amount: 20 })).status).toBe(409);
      expect(fake.made).toHaveLength(1);
      expect((await press(g, { amount: 20, requestKey: requestKey() })).status).toBe(200);
      await age(g, 61);
      expect((await press(g, { amount: 20 })).status).toBe(200);
      expect(fake.made).toHaveLength(3);
      expect(await refunded(g)).toBe(60);
    });

    it("two intended refunds of the same amount, even at the same time", async () => {
      const g = await gift();
      const answers = await Promise.all([1, 2].map(() => press(g, { amount: 20, requestKey: requestKey() })));
      expect(answers.map((a) => a.status)).toEqual([200, 200]);
      expect(fake.made).toHaveLength(2);
      expect(await refunded(g)).toBe(40);
    });

    it("different refunds at once never add up to more than the gift", async () => {
      const g = await gift();
      await atOnce([1, 2, 3].map(() => () => press(g, { amount: 60, requestKey: requestKey() })));
      expect(fake.made).toHaveLength(1);
      expect(await refunded(g)).toBe(60);
    });

    it("Stripe's answer lost, refund made: found and recorded", async () => {
      const g = await gift();
      fake.answer = "lost";
      expect((await press(g, { amount: 20, requestKey: requestKey() })).status).toBe(200);
      expect(await refunded(g)).toBe(20);
      expect(await rows(g)).toHaveLength(1);
    });

    it("Stripe can't be reached at all: the amount stays set aside, then the repeat finds it", async () => {
      const g = await gift();
      Object.assign(fake, { answer: "lost", listFails: true });
      const body = { amount: 70, requestKey: requestKey() };
      expect((await press(g, body)).status).toBe(503);
      expect((await press(g, body)).status).toBe(409);
      expect((await press(g, { amount: 70, requestKey: requestKey() })).status).toBe(409);
      Object.assign(fake, { answer: "ok", listFails: false });
      expect((await press(g, body)).body.data).toMatchObject({ marked: true, providerRefundId: fake.made[0].id });
      expect(fake.made).toHaveLength(1);
      expect(await refunded(g)).toBe(70);
      expect(await audits(g, "giving.refund_requested")).toMatchObject([{ actorId: user, after: { amountCents: 7000, reason: "Fictional reason" } }]);
    });

    it("no answer and not made: set aside for ten minutes, then the repeat sends it", async () => {
      const g = await gift();
      fake.answer = "lost, and not made";
      const body = { amount: 70, requestKey: requestKey() };
      expect((await press(g, body)).status).toBe(503);
      fake.answer = "ok";
      expect((await press(g, body)).status).toBe(409);
      expect(fake.made).toHaveLength(0);
      await age(g, 11);
      expect((await press(g, body)).status).toBe(200);
      expect(fake.made).toHaveLength(1);
      expect(await refunded(g)).toBe(70);
    });

    it("refused by Stripe: nothing stays set aside", async () => {
      const g = await gift();
      fake.answer = "refused";
      const body = { amount: 100, requestKey: requestKey() };
      expect((await press(g, body)).status).toBe(500);
      expect(await rows(g)).toHaveLength(0);
      fake.answer = "ok";
      expect((await press(g, body)).status).toBe(200);
      expect(await refunded(g)).toBe(100);
    });

    it.each(["with", "without"])("the notice overtakes Stripe's answer, %s our reference in it", async (reference) => {
      const g = await gift();
      fake.during = (refund) => updated(reference === "with" ? refund : { ...refund, metadata: {} }, "succeeded");
      const body = { amount: 20, requestKey: requestKey() };
      expect((await press(g, body)).status).toBe(200);
      expect((await press(g, body)).status).toBe(200);
      expect(fake.made).toHaveLength(1);
      expect(await rows(g)).toMatchObject([{ status: "succeeded", providerRefundId: fake.made[0].id }]);
      expect(await prisma.contribution.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({ refundReason: "Fictional reason", refundedByUserId: user });
      expect(await refunded(g)).toBe(20);
    });
  });

  describe("a refund the bank rejects later", () => {
    it("no longer counts, is audited once and can be refunded again; repeated and late notices change nothing", async () => {
      const g = await gift({ contributionNumber: `CTR-${tag}-rejected` });
      const { runGivingReport } = await import("@/lib/giving/reports");
      const range = { from: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), to: new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10) };
      const inReport = async () => (await runGivingReport(org, "refunds", range)).rows.filter((row) => row[0] === `CTR-${tag}-rejected`).map((row) => [row[2], row[7]]);
      await press(g, { amount: 100, requestKey: requestKey() });
      expect(await inReport()).toEqual([["Refund", "$100.00"]]);
      const [refund] = fake.made;
      refund.status = "failed";
      await updated(refund, "failed");
      await updated(refund, "failed", "refund.failed");
      await updated(refund, "succeeded");
      await updated(refund, "pending");
      await notice("charge.refunded", { id: `ch_${g.providerPaymentIntentId}`, object: "charge", payment_intent: g.providerPaymentIntentId, amount_refunded: 0, metadata: {} });

      expect(await prisma.contribution.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({ refundedAmount: null, refundedAt: null, providerRefundId: null });
      expect(await rows(g)).toMatchObject([{ status: "failed", amountCents: 10000 }]);
      expect(await audits(g, "giving.refund_failed")).toMatchObject([{ after: { amountCents: 10000, refundedCentsBefore: 10000, refundedCentsAfter: 0 } }]);
      expect(await inReport()).toEqual([["Refund", "$100.00"], ["Refund failed", "-$100.00"]]);

      expect((await press(g, { amount: 100, requestKey: requestKey() })).status).toBe(200);
      expect(await refunded(g)).toBe(100);
    });

    it("leaves the gift's other refunds counted", async () => {
      const g = await gift();
      await press(g, { amount: 30, requestKey: requestKey() });
      await press(g, { amount: 50, requestKey: requestKey() });
      await updated(fake.made[1], "failed");
      expect(await prisma.contribution.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({ providerRefundId: fake.made[0].id });
      expect(await refunded(g)).toBe(30);
    });

    it("the rejection arrives before the success: never counted", async () => {
      const g = await gift();
      const refund = { id: `re_${tag}_${++seq}`, amount: 2500, status: "failed", payment_intent: g.providerPaymentIntentId as string, metadata: {} };
      await updated(refund, "failed");
      await updated(refund, "succeeded");
      expect(await refunded(g)).toBe(0);
      expect(await audits(g, "giving.refund_failed")).toHaveLength(1);
    });

    it("the same rejection twice at once is taken off once", async () => {
      const g = await gift();
      await press(g, { amount: 30, requestKey: requestKey() });
      await press(g, { amount: 30, requestKey: requestKey() });
      await Promise.all([1, 2, 3].map(() => updated(fake.made[1], "failed")));
      expect(await refunded(g)).toBe(30);
      expect(await audits(g, "giving.refund_failed")).toHaveLength(1);
    });

    it("staff see it on Giving Operations, however old the gift, and other organizations don't", async () => {
      const g = await gift({ contributionDate: new Date("2020-01-01"), contributionNumber: `CTR-${tag}` });
      await press(g, { amount: 12.34, requestKey: requestKey() });
      await updated(fake.made[0], "failed");
      const page = (await import("@/app/giving/operations/page")).default;
      const shown = JSON.stringify(await page());
      expect(shown).toContain('"failedRefunds":[{');
      expect(shown).toContain(`"amount":12.34`);
      expect(shown).toContain(`"contribution":"CTR-${tag}"`);
      const other = await prisma.organization.create({ data: { slug: `${tag}-other`, name: "Other Church", primaryVertical: "CHURCH", billingExempt: true } });
      await prisma.orgSettings.create({ data: { organizationId: other.id, contributionsEnabled: true } });
      signedIn.organizationId = other.id;
      expect(JSON.stringify(await page())).toContain('"failedRefunds":[]');
      signedIn.organizationId = org;
    });
  });

  describe("a refund that is pending first", () => {
    it("is recorded once from refund.updated alone, and can't be sent again meanwhile", async () => {
      const g = await gift();
      fake.status = "pending";
      const body = { amount: 60, requestKey: requestKey() };
      expect((await press(g, body)).body.data).toMatchObject({ marked: false, providerStatus: "pending", providerRefundId: fake.made[0].id });
      expect(await refunded(g)).toBe(0);
      expect((await press(g, body)).body.data).toMatchObject({ marked: false, providerStatus: "pending" });
      expect((await press(g, { amount: 60, requestKey: requestKey() })).status).toBe(409);
      expect((await press(g, { amount: 60 })).status).toBe(409);
      expect(fake.made).toHaveLength(1);

      const [refund] = fake.made;
      refund.status = "succeeded";
      await updated(refund, "succeeded");
      await updated(refund, "succeeded");
      await updated(refund, "pending");
      await notice("charge.refunded", { id: `ch_${g.providerPaymentIntentId}`, object: "charge", payment_intent: g.providerPaymentIntentId, amount_refunded: 6000, metadata: {} });
      expect(await refunded(g)).toBe(60);
      expect(await rows(g)).toMatchObject([{ status: "succeeded", providerRefundId: refund.id }]);
      expect(await prisma.contribution.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({ refundReason: "Fictional reason", refundedByUserId: user });
    });

    it("all of it pending, no amount given: refused", async () => {
      const g = await gift();
      fake.status = "pending";
      await press(g, { requestKey: requestKey() });
      expect(await press(g, { requestKey: requestKey() })).toMatchObject({ status: 409, body: { error: expect.stringContaining("still being processed") } });
      expect(fake.made).toHaveLength(1);
    });

    it("that fails: the money can be refunded again, and staff are told", async () => {
      const g = await gift();
      fake.status = "pending";
      await press(g, { amount: 100, requestKey: requestKey() });
      fake.made[0].status = "failed";
      await updated(fake.made[0], "failed");
      expect(await refunded(g)).toBe(0);
      expect(await audits(g, "giving.refund_failed")).toHaveLength(1);
      fake.status = "succeeded";
      expect((await press(g, { amount: 100, requestKey: requestKey() })).status).toBe(200);
      expect(await refunded(g)).toBe(100);
    });

    it("whose notice never comes is settled by asking Stripe at the next refund", async () => {
      const g = await gift();
      fake.status = "pending";
      await press(g, { amount: 60, requestKey: requestKey() });
      fake.made[0].status = "succeeded";
      fake.status = "succeeded";
      expect((await press(g, { amount: 40, requestKey: requestKey() })).status).toBe(200);
      expect(await refunded(g)).toBe(100);
    });

    it("counted meanwhile by the previous version is not counted again", async () => {
      const g = await gift();
      fake.status = "pending";
      await press(g, { amount: 60, requestKey: requestKey() });
      fake.made[0].status = "succeeded";
      // What the previous version writes when charge.refunded arrives.
      await prisma.contributionRefundEvent.create({
        data: { organizationId: org, contributionId: g.id, providerRefundId: fake.made[0].id, amountCents: 6000, status: "succeeded", source: "charge.refunded" },
      });
      await prisma.contribution.update({ where: { id: g.id }, data: { refundedAmount: 60, refundedAt: new Date(), providerRefundId: fake.made[0].id } });
      await updated(fake.made[0], "succeeded");
      expect(await refunded(g)).toBe(60);
      expect(await rows(g)).toHaveLength(1);
    });
  });

  it("gifts on Unestra's own Stripe account: refund.updated counts there too", async () => {
    const g = await gift({ stripeConnectedAccountId: null, providerAccountContext: null });
    const refund = { id: `re_${tag}_${++seq}`, object: "refund", amount: 2500, status: "succeeded", payment_intent: g.providerPaymentIntentId, metadata: {} };
    await notice("refund.updated", refund, "platform");
    expect(await refunded(g)).toBe(25);
    await notice("refund.updated", { ...refund, status: "failed" }, "platform");
    expect(await refunded(g)).toBe(0);
  });

  it("a notice from another organization's account changes nothing", async () => {
    const g = await gift({ stripeConnectedAccountId: `acct_${tag}_other` });
    await updated({ id: `re_${tag}_${++seq}`, amount: 2500, status: "succeeded", payment_intent: g.providerPaymentIntentId as string, metadata: {} }, "succeeded");
    expect(await refunded(g)).toBe(0);
  });
});
