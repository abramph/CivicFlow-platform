import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stage 1 — the event ledger beyond the reported faults: interrupted work,
 * events needing review, the connected-account route, the recovery jobs and
 * the drift report. Same stand-in for Stripe and same database rules as
 * stage1-stripe-faults.integration.test.ts.
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";
const SECRET = "whsec_stage1_fixture";

const stripeTruth = new Map<string, Record<string, unknown>>();
let retrieveFails = 0;
const checkoutSessions = new Map<string, Record<string, unknown>>(); // by payment intent
let stripeEvents: Record<string, unknown>[] = [];
const charges = new Map<string, Record<string, unknown>>();
const invoices = new Map<string, Record<string, unknown>>();
vi.mock("stripe", async () => {
  const actual = await vi.importActual<typeof import("stripe")>("stripe");
  class FakeStripe {
    static webhooks = actual.default.webhooks;
    static errors = actual.default.errors;
    webhooks = actual.default.webhooks;
    events = {
      retrieve: async (id: string) => {
        const found = stripeEvents.find((e) => e.id === id);
        if (!found) throw new Error("No such event");
        return structuredClone(found);
      },
      list: ({ created, types }: { created: { gte: number; lte: number }; types: string[] }) =>
        (async function* () {
          for (const e of stripeEvents) {
            if ((e.created as number) >= created.gte && (e.created as number) <= created.lte && types.includes(e.type as string)) yield structuredClone(e);
          }
        })(),
    };
    checkout = {
      sessions: {
        list: async ({ payment_intent }: { payment_intent: string }) => ({ data: checkoutSessions.has(payment_intent) ? [checkoutSessions.get(payment_intent)] : [] }),
      },
    };
    charges = { retrieve: async (id: string) => structuredClone(charges.get(id)) };
    invoices = { retrieve: async (id: string) => structuredClone(invoices.get(id)) };
    subscriptions = {
      retrieve: async (id: string) => {
        if (retrieveFails > 0) {
          retrieveFails -= 1;
          throw new Error("Stripe is temporarily unavailable");
        }
        const sub = stripeTruth.get(id);
        if (!sub) throw Object.assign(new Error("No such subscription"), { code: "resource_missing", statusCode: 404 });
        return structuredClone(sub);
      },
    };
  }
  return { default: FakeStripe };
});
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
vi.mock("@/lib/env", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getServerEnv: () => ({ STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_CONNECT_WEBHOOK_SECRET: SECRET, STRIPE_TEST_SECRET_KEY: "sk_test_fixture" }),
}));

describe.skipIf(!RUN)("stage 1 Stripe event ledger — real database", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  let POST: (request: Request) => Promise<Response>;
  const tag = `s1r${Date.now().toString(36)}`;
  let seq = 0;
  const PERIOD = 1_790_000_000;

  function sub(id: string, organizationId: string, over: Record<string, unknown> = {}) {
    return {
      id,
      object: "subscription",
      status: "active",
      customer: `cus_${id}`,
      current_period_start: PERIOD,
      current_period_end: PERIOD + 2_592_000,
      cancel_at_period_end: false,
      items: { data: [{ id: `si_${id}`, quantity: 1, price: { id: "price_stage1_pta" } }] },
      metadata: { organizationId },
      ...over,
    };
  }
  let connectPOST: (request: Request) => Promise<Response>;
  let recovery: typeof import("@/lib/stripe-webhooks/recovery");
  const HOUR_AGO = Math.floor(Date.now() / 1000) - 3600;
  const row = (stripeEventId: string) => prisma.stripeWebhookEvent.findUniqueOrThrow({ where: { stripeEventId } });
  const event = (type: string, object: unknown, id = `evt_${tag}_${++seq}`) => ({ id, type, created: HOUR_AGO + seq, data: { object } });
  async function deliver(payload: object, to: "stripe" | "stripe-connect" = "stripe") {
    const body = JSON.stringify(payload);
    const header = Stripe.webhooks.generateTestHeaderString({ payload: body, secret: SECRET });
    return (to === "stripe" ? POST : connectPOST)(new Request(`https://portal.test/api/webhooks/${to}`, { method: "POST", headers: { "stripe-signature": header }, body }));
  }
  const makeOrg = () =>
    prisma.organization.create({ data: { slug: `${tag}-${++seq}`, name: "Billing Example", primaryVertical: "PTA", plan: "free" } });

  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    process.env.STRIPE_PRICE_PTA_MONTHLY = "price_stage1_pta";
    process.env.STRIPE_PRICE_SMS_ADDON_MONTHLY = "price_stage1_sms";
    ({ prisma } = await import("@/lib/prisma"));
    ({ POST } = await import("@/app/api/webhooks/stripe/route"));
    ({ POST: connectPOST } = await import("@/app/api/webhooks/stripe-connect/route"));
    recovery = await import("@/lib/stripe-webhooks/recovery");
  });
  beforeEach(() => {
    stripeTruth.clear();
    retrieveFails = 0;
    stripeEvents = [];
  });
  afterAll(async () => {
    await prisma?.stripeWebhookEvent.deleteMany({ where: { stripeEventId: { startsWith: `evt_${tag}` } } });
    await prisma?.stripeProcessedEffect.deleteMany({ where: { stripeEventId: { startsWith: `evt_${tag}` } } });
    const ours = { organization: { slug: { startsWith: tag } } };
    await prisma?.contribution.deleteMany({ where: ours });
    await prisma?.recurringContributionSchedule.deleteMany({ where: ours });
    await prisma?.fund.deleteMany({ where: ours });
    await prisma?.organizationStripeAccount.deleteMany({ where: { organization: { slug: { startsWith: tag } } } });
    await prisma?.organization.deleteMany({ where: { slug: { startsWith: tag } } });
    await prisma?.user.deleteMany({ where: { email: { endsWith: `.${tag}@example.org` } } });
    await prisma?.$disconnect();
  });

  it("a copy arriving while the first is being handled is told to come back, not 'done'", async () => {
    const org = await makeOrg();
    const id = `sub_${tag}_busy`;
    stripeTruth.set(id, sub(id, org.id));
    const payload = event("customer.subscription.updated", sub(id, org.id));
    await prisma.stripeWebhookEvent.create({
      data: { stripeEventId: payload.id, type: payload.type, status: "PROCESSING", claimToken: "other", leaseExpiresAt: new Date(Date.now() + 60_000) },
    });
    expect((await deliver(payload)).status).toBe(409);
    // The worker that held it died: once its claim runs out the next copy does the work.
    await prisma.stripeWebhookEvent.update({ where: { stripeEventId: payload.id }, data: { leaseExpiresAt: new Date(0) } });
    expect((await deliver(payload)).status).toBe(200);
    expect(await row(payload.id)).toMatchObject({ status: "PROCESSED", attempts: 2 });
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: org.id } })).plan).toBe("pta_monthly");
  });

  it("keeps the reason an event failed, then clears it on success", async () => {
    const org = await makeOrg();
    const id = `sub_${tag}_why`;
    stripeTruth.set(id, sub(id, org.id));
    const payload = event("customer.subscription.updated", sub(id, org.id));
    retrieveFails = 1;
    await deliver(payload);
    expect(await row(payload.id)).toMatchObject({ status: "FAILED", lastError: "Stripe is temporarily unavailable" });
    await deliver(payload);
    expect(await row(payload.id)).toMatchObject({ status: "PROCESSED", lastError: null });
  });

  it("flags a subscription that belongs to nobody, or has an unknown price", async () => {
    const org = await makeOrg();
    const [orphan, odd] = [`sub_${tag}_orphan`, `sub_${tag}_odd`];
    stripeTruth.set(orphan, sub(orphan, org.id, { metadata: {} }));
    stripeTruth.set(odd, sub(odd, org.id, { items: { data: [{ id: "si", quantity: 1, price: { id: "price_nobody_configured" } }] } }));
    const [a, b] = [event("customer.subscription.updated", { id: orphan, metadata: {} }), event("customer.subscription.updated", { id: odd, metadata: {} })];
    expect((await deliver(a)).status).toBe(200);
    expect((await deliver(b)).status).toBe(200);
    expect(await row(a.id)).toMatchObject({ status: "NEEDS_REVIEW" });
    expect(await row(b.id)).toMatchObject({ status: "NEEDS_REVIEW", lastError: expect.stringMatching(/price/) });
  });

  it("two payments at once are both applied to the balance", async () => {
    const org = await makeOrg();
    const member = await prisma.orgMember.create({ data: { organizationId: org.id, firstName: "Two", lastName: "Payments" } });
    const link = await prisma.paymentLink.create({ data: { organizationId: org.id, slug: `${tag}-two`, title: "Dues" } });
    const account = await prisma.duesAccount.create({ data: { organizationId: org.id, memberId: member.id, name: "Dues" } });
    const charge = await prisma.duesCharge.create({
      data: { organizationId: org.id, memberId: member.id, duesAccountId: account.id, periodStart: new Date(), periodEnd: new Date(), dueDate: new Date(), amountDue: 100 },
    });
    await Promise.all(
      [1, 2].map((n) =>
        deliver(event("checkout.session.completed", {
          id: `cs_${tag}_two${n}`, mode: "payment", payment_status: "paid", amount_total: 3000,
          metadata: { organizationId: org.id, paymentLinkId: link.id, paymentType: "dues", memberId: member.id },
        }))
      )
    );
    expect(Number((await prisma.duesCharge.findUniqueOrThrow({ where: { id: charge.id } })).amountPaid)).toBe(60);
    expect((await prisma.paymentLink.findUniqueOrThrow({ where: { id: link.id } })).useCount).toBe(2);
  });

  it("does not record again a payment the previous version had already recorded", async () => {
    const org = await makeOrg();
    const member = await prisma.orgMember.create({ data: { organizationId: org.id, firstName: "Already", lastName: "Paid" } });
    const link = await prisma.paymentLink.create({ data: { organizationId: org.id, slug: `${tag}-old`, title: "Dues" } });
    await prisma.duesPayment.create({
      data: { organizationId: org.id, memberId: member.id, amount: 20, paymentDate: new Date(), method: "STRIPE", reference: `cs_${tag}_old` },
    });
    await deliver(event("checkout.session.completed", {
      id: `cs_${tag}_old`, mode: "payment", payment_status: "paid", amount_total: 2000,
      metadata: { organizationId: org.id, paymentLinkId: link.id, paymentType: "dues", memberId: member.id },
    }));
    expect(await prisma.duesPayment.count({ where: { memberId: member.id } })).toBe(1);
  });

  describe("connected accounts", () => {
    async function connected() {
      const org = await makeOrg();
      const stripeAccountId = `acct_${tag}_${seq}`;
      await prisma.organizationStripeAccount.create({ data: { organizationId: org.id, stripeAccountId, accountMode: "test" } });
      return { org, stripeAccountId };
    }

    it("records a campaign payment once across a failure, a retry and a repeat", async () => {
      const { org, stripeAccountId } = await connected();
      const linkId = `link_${tag}_c`;
      // At its maximum, so that counting the use fails the first time.
      await prisma.paymentLink.create({ data: { id: linkId, organizationId: org.id, slug: linkId, title: "Drive", useCount: 2_147_483_647 } });
      const payload = { ...event("checkout.session.completed", {
        id: `cs_${tag}_c`, mode: "payment", payment_status: "paid", amount_total: 5000, currency: "usd",
        metadata: { organizationId: org.id, paymentLinkId: linkId, paymentType: "campaign" },
      }), account: stripeAccountId };
      expect((await deliver(payload, "stripe-connect")).status).toBe(500);
      expect(await prisma.contribution.count({ where: { organizationId: org.id } })).toBe(0); // nothing half-recorded
      await prisma.paymentLink.update({ where: { id: linkId }, data: { useCount: 0 } });
      expect((await deliver(payload, "stripe-connect")).status).toBe(200);
      expect((await deliver(payload, "stripe-connect")).status).toBe(200);
      expect(await prisma.contribution.count({ where: { organizationId: org.id } })).toBe(1);
    });

    it("records nothing, and asks for review, when the payment names another organization", async () => {
      const { stripeAccountId } = await connected();
      const victim = await makeOrg();
      const payload = { ...event("checkout.session.completed", {
        id: `cs_${tag}_x`, mode: "payment", payment_status: "paid", amount_total: 5000, currency: "usd",
        metadata: { organizationId: victim.id, paymentLinkId: "any", paymentType: "campaign" },
      }), account: stripeAccountId };
      await deliver(payload, "stripe-connect");
      expect(await prisma.contribution.count({ where: { organizationId: victim.id } })).toBe(0);
      expect((await row(payload.id)).status).toBe("NEEDS_REVIEW");
    });
  });

  describe("recovery jobs", () => {
    it("repairs a failed event without Stripe resending it", async () => {
      const org = await makeOrg();
      const id = `sub_${tag}_job`;
      stripeTruth.set(id, sub(id, org.id));
      const payload = event("customer.subscription.updated", sub(id, org.id));
      stripeEvents = [payload];
      retrieveFails = 1;
      await deliver(payload);
      expect(await recovery.retryFailedStripeEvents()).toMatchObject({ found: 0 }); // give Stripe's own retry a chance first
      await prisma.$executeRaw`UPDATE "StripeWebhookEvent" SET "updatedAt" = now() - interval '1 hour' WHERE "stripeEventId" = ${payload.id}`;
      expect(await recovery.retryFailedStripeEvents()).toMatchObject({ found: 1, recovered: 1 });
      expect((await prisma.organization.findUniqueOrThrow({ where: { id: org.id } })).plan).toBe("pta_monthly");
    });

    it("picks up an event that never arrived, once", async () => {
      const org = await makeOrg();
      const id = `sub_${tag}_missed`;
      stripeTruth.set(id, sub(id, org.id));
      stripeEvents = [event("customer.subscription.created", sub(id, org.id))];
      expect(await recovery.recoverMissedPlatformEvents()).toMatchObject({ recovered: 1 });
      expect(await recovery.recoverMissedPlatformEvents()).toMatchObject({ recovered: 0 });
      expect((await prisma.organization.findUniqueOrThrow({ where: { id: org.id } })).plan).toBe("pta_monthly");
    });

    it("reports a subscription that differs from Stripe and changes nothing", async () => {
      const org = await makeOrg();
      const id = `sub_${tag}_drift`;
      stripeTruth.set(id, sub(id, org.id));
      await deliver(event("customer.subscription.created", sub(id, org.id)));
      expect((await recovery.reportSubscriptionDrift()).drifted.filter((d) => d.organizationId === org.id)).toEqual([]);
      stripeTruth.set(id, sub(id, org.id, { status: "canceled" }));
      expect((await recovery.reportSubscriptionDrift()).drifted).toContainEqual({ organizationId: org.id, stripeSubscriptionId: id, fields: ["status"] });
      expect((await prisma.organization.findUniqueOrThrow({ where: { id: org.id } })).plan).toBe("pta_monthly");
    });
  });

  describe("after the independent review", () => {
    async function connected() {
      const org = await makeOrg();
      await prisma.orgSettings.create({ data: { organizationId: org.id, contributionsEnabled: true } });
      const account = `acct_${tag}_${++seq}`;
      await prisma.organizationStripeAccount.create({ data: { organizationId: org.id, stripeAccountId: account, accountMode: "test" } });
      const fund = await prisma.fund.create({ data: { organizationId: org.id, name: "General" } });
      const on = (type: string, object: unknown, over: Record<string, unknown> = {}) => ({ ...event(type, object), account, ...over });
      return { org, account, fund, on };
    }
    const person = async () =>
      prisma.user.create({ data: { email: `giver${++seq}.${tag}@example.org`, displayName: "Giver Example", passwordHash: "not-a-real-hash", emailVerified: true } });
    async function recurring() {
      const base = await connected();
      const user = await person();
      const schedule = await prisma.recurringContributionSchedule.create({
        data: { organizationId: base.org.id, contributorUserId: user.id, fundId: base.fund.id, amount: 25, currency: "USD", frequency: "MONTHLY", status: "PENDING_SETUP" },
      });
      const subId = `sub_${tag}_gift${++seq}`;
      const metadata = { paymentType: "giving-recurring", organizationId: base.org.id, scheduleId: schedule.id };
      const invoice = { id: `in_${subId}`, subscription: subId, amount_paid: 2500, currency: "usd", subscription_details: { metadata } };
      const checkout = { id: `cs_${subId}`, mode: "subscription", payment_status: "paid", subscription: subId, customer: `cus_${subId}`, metadata };
      return { ...base, schedule, subId, metadata, invoice, checkout };
    }

    it("a first recurring gift whose payment arrives before its checkout is not lost", async () => {
      const g = await recurring();
      const paid = g.on("invoice.paid", g.invoice);
      expect((await deliver(paid, "stripe-connect")).status).toBe(500); // Stripe will send it again
      expect((await deliver(g.on("checkout.session.completed", g.checkout), "stripe-connect")).status).toBe(200);
      expect((await deliver(paid, "stripe-connect")).status).toBe(200);
      expect(await prisma.contribution.count({ where: { organizationId: g.org.id } })).toBe(1);
      // Only for two days; then somebody has to look.
      const other = await recurring();
      const old = other.on("invoice.paid", other.invoice, { created: HOUR_AGO - 4 * 86_400 });
      expect((await deliver(old, "stripe-connect")).status).toBe(200);
      expect(await row(old.id)).toMatchObject({ status: "NEEDS_REVIEW" });
    });

    it("a first gift is recorded at the first notice when its checkout follows within a moment", async () => {
      const g = await recurring();
      const now = { created: Math.floor(Date.now() / 1000) };
      const paid = deliver(g.on("invoice.paid", g.invoice, now), "stripe-connect");
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(await prisma.contribution.count({ where: { organizationId: g.org.id } })).toBe(0);
      expect((await deliver(g.on("checkout.session.completed", g.checkout, now), "stripe-connect")).status).toBe(200);
      expect((await paid).status).toBe(200);
      expect(await prisma.contribution.count({ where: { organizationId: g.org.id } })).toBe(1);
      // Without the checkout, Stripe still has to send it again.
      const alone = await recurring();
      expect((await deliver(alone.on("invoice.paid", alone.invoice, now), "stripe-connect")).status).toBe(500);
      expect(await prisma.contribution.count({ where: { organizationId: alone.org.id } })).toBe(0);
    }, 15_000);

    it("an organization's own subscriptions, unrelated to us, are not waited for", async () => {
      const c = await connected();
      const id = `sub_${tag}_theirs`;
      stripeTruth.set(id, { id, metadata: {} });
      expect((await deliver(c.on("invoice.paid", { id: `in_${id}`, subscription: id, amount_paid: 500 }), "stripe-connect")).status).toBe(200);
      // One Stripe no longer knows ends with a person, not in endless failures.
      const gone = c.on("invoice.paid", { id: "in_gone", subscription: `sub_${tag}_unknown`, amount_paid: 500 }, { created: HOUR_AGO - 4 * 86_400 });
      expect((await deliver(gone, "stripe-connect")).status).toBe(200);
      expect(await row(gone.id)).toMatchObject({ status: "NEEDS_REVIEW" });
    });

    it("a member's recurring gift can never become the organization's plan", async () => {
      const org = await makeOrg();
      const id = `sub_${tag}_giftplan`;
      stripeTruth.set(id, sub(id, org.id, { metadata: { organizationId: org.id, paymentType: "giving-recurring" } }));
      await deliver(event("invoice.paid", { id: `in_${id}`, subscription: id, amount_paid: 2500 }));
      expect(await prisma.subscription.count({ where: { organizationId: org.id } })).toBe(0);
      expect((await prisma.organization.findUniqueOrThrow({ where: { id: org.id } })).plan).toBe("free");
    });

    it("a repeated failure notice counts once when the first attempt broke off", async () => {
      const g = await recurring();
      await deliver(g.on("checkout.session.completed", g.checkout), "stripe-connect");
      const audit = await import("@/lib/audit");
      const { markRecurringInvoiceFailed } = await import("@/lib/giving/recurring");
      const broken = vi.spyOn(audit, "createAuditEvent").mockRejectedValueOnce(new Error("connection lost"));
      const failure = { providerSubscriptionId: g.subId, providerInvoiceId: g.invoice.id, requiresAction: false };
      await expect(markRecurringInvoiceFailed(failure)).rejects.toThrow("connection lost");
      broken.mockRestore();
      await markRecurringInvoiceFailed(failure);
      expect((await prisma.recurringContributionSchedule.findUniqueOrThrow({ where: { id: g.schedule.id } })).failureCount).toBe(1);
    });

    it("a payment for a member deleted since checkout is kept or flagged, never stuck", async () => {
      const c = await connected();
      const link = await prisma.paymentLink.create({ data: { organizationId: c.org.id, slug: `${tag}-gone`, title: "Dues" } });
      const dues = c.on("checkout.session.completed", {
        id: `cs_${tag}_gone1`, mode: "payment", payment_status: "paid", amount_total: 3000,
        metadata: { organizationId: c.org.id, paymentLinkId: link.id, paymentType: "dues", memberId: "deleted-member" },
      });
      expect((await deliver(dues, "stripe-connect")).status).toBe(200);
      expect(await row(dues.id)).toMatchObject({ status: "NEEDS_REVIEW", lastError: expect.stringMatching(/deleted/) });
      const gift = c.on("checkout.session.completed", {
        id: `cs_${tag}_gone2`, mode: "payment", payment_status: "paid", amount_total: 4000, currency: "usd", payment_intent: `pi_${tag}_gone2`,
        metadata: { organizationId: c.org.id, paymentType: "giving", givingFundId: c.fund.id, memberId: "deleted-member" },
      });
      expect((await deliver(gift, "stripe-connect")).status).toBe(200);
      expect(await prisma.contribution.findFirstOrThrow({ where: { organizationId: c.org.id } })).toMatchObject({ memberId: null });
    });

    it("a late 'opened' notice doesn't reopen a decided dispute", async () => {
      const c = await connected();
      const pi = `pi_${tag}_dispute`;
      const gift = await prisma.contribution.create({
        data: { organizationId: c.org.id, amount: 10, contributionDate: new Date(), paymentMethod: "STRIPE", providerPaymentIntentId: pi, stripeConnectedAccountId: c.account },
      });
      await deliver(c.on("charge.dispute.closed", { id: "dp_1", payment_intent: pi, status: "won" }), "stripe-connect");
      await deliver(c.on("charge.dispute.created", { id: "dp_1", payment_intent: pi, status: "needs_response" }), "stripe-connect");
      expect((await prisma.contribution.findUniqueOrThrow({ where: { id: gift.id } })).providerDisputeStatus).toBe("won");
    });

    it("a dispute that arrives before its gift is applied once the gift is recorded", async () => {
      const c = await connected();
      const pi = `pi_${tag}_early`;
      charges.set("ch_early", { id: "ch_early", payment_intent: pi, metadata: { paymentType: "public-giving", organizationId: c.org.id } });
      const opened = c.on("charge.dispute.created", { id: "dp_early", charge: "ch_early", amount: 4000, payment_intent: pi, status: "needs_response" });
      expect((await deliver(opened, "stripe-connect")).status).toBe(500);
      const gift = await prisma.contribution.create({
        data: { organizationId: c.org.id, amount: 40, contributionDate: new Date(), paymentMethod: "STRIPE", providerPaymentIntentId: pi, stripeConnectedAccountId: c.account },
      });
      expect((await deliver(opened, "stripe-connect")).status).toBe(200);
      expect((await prisma.contribution.findUniqueOrThrow({ where: { id: gift.id } })).providerDisputeStatus).toBe("needs_response");
      expect(await row(opened.id)).toMatchObject({ status: "PROCESSED" });
    });

    it.each(["campaign", "event", ""])("a dispute or refund that arrives before its payment-link payment (%s) waits for it", async (paymentType) => {
      const c = await connected();
      const link = await prisma.paymentLink.create({ data: { organizationId: c.org.id, slug: `${tag}-l${++seq}`, title: "Link" } });
      const pi = `pi_${tag}_link${seq}`;
      const charge = { id: `ch_link${seq}`, payment_intent: pi, metadata: {}, invoice: null, amount_refunded: 0 };
      const checkout = { id: `cs_${pi}`, mode: "payment", payment_status: "paid", amount_total: 2500, currency: "usd", payment_intent: pi, metadata: { organizationId: c.org.id, paymentLinkId: link.id, paymentType } };
      charges.set(charge.id, charge);
      checkoutSessions.set(pi, checkout);
      const opened = c.on("charge.dispute.created", { id: `dp_${pi}`, charge: charge.id, amount: 2500, payment_intent: pi, status: "needs_response" });
      expect((await deliver(opened, "stripe-connect")).status).toBe(500);
      expect((await deliver(c.on("charge.refunded", charge), "stripe-connect")).status).toBe(500);
      expect((await deliver(c.on("checkout.session.completed", checkout), "stripe-connect")).status).toBe(200);
      expect((await deliver(opened, "stripe-connect")).status).toBe(200);
      expect((await prisma.contribution.findFirstOrThrow({ where: { organizationId: c.org.id } })).providerDisputeStatus).toBe("needs_response");
      expect(await row(opened.id)).toMatchObject({ status: "PROCESSED" });
    });

    it("a payment-link payment recorded without its payment number goes to a person at once", async () => {
      const c = await connected();
      const pi = `pi_${tag}_nolink`;
      charges.set("ch_nolink", { id: "ch_nolink", payment_intent: pi, metadata: {} });
      checkoutSessions.set(pi, { id: `cs_${pi}`, metadata: { paymentLinkId: "link", paymentType: "campaign" } });
      await prisma.stripeProcessedEffect.create({ data: { key: `payment-link:cs_${pi}`, stripeEventId: `evt_${pi}` } });
      const opened = c.on("charge.dispute.created", { id: "dp_nolink", charge: "ch_nolink", amount: 900, payment_intent: pi, status: "needs_response" });
      expect((await deliver(opened, "stripe-connect")).status).toBe(200);
      expect(await row(opened.id)).toMatchObject({ status: "NEEDS_REVIEW" });
    });

    it("a dispute that arrives before its monthly gift waits for it; one about their own subscription does not", async () => {
      const g = await recurring();
      const pi = `pi_${tag}_monthly`;
      invoices.set(g.invoice.id, g.invoice);
      charges.set("ch_monthly", { id: "ch_monthly", payment_intent: pi, metadata: {}, invoice: g.invoice.id });
      const opened = g.on("charge.dispute.created", { id: "dp_monthly", charge: "ch_monthly", amount: 2500, payment_intent: pi, status: "needs_response" });
      expect((await deliver(opened, "stripe-connect")).status).toBe(500);
      await deliver(g.on("checkout.session.completed", g.checkout), "stripe-connect");
      expect((await deliver(g.on("invoice.paid", { ...g.invoice, payment_intent: pi }), "stripe-connect")).status).toBe(200);
      expect((await deliver(opened, "stripe-connect")).status).toBe(200);
      expect((await prisma.contribution.findFirstOrThrow({ where: { organizationId: g.org.id } })).providerDisputeStatus).toBe("needs_response");

      invoices.set("in_theirs", { id: "in_theirs", subscription: "sub_theirs", subscription_details: { metadata: {} } });
      charges.set("ch_theirs", { id: "ch_theirs", payment_intent: `${pi}_theirs`, metadata: {}, invoice: "in_theirs" });
      const theirs = g.on("charge.dispute.created", { id: "dp_theirs", charge: "ch_theirs", amount: 900, payment_intent: `${pi}_theirs`, status: "needs_response" });
      expect((await deliver(theirs, "stripe-connect")).status).toBe(200);
      expect(await row(theirs.id)).toMatchObject({ status: "NEEDS_REVIEW" });
    });

    it("a dispute without a payment number goes to a person", async () => {
      const c = await connected();
      const opened = c.on("charge.dispute.created", { id: "dp_none", charge: "ch_none", amount: 900, payment_intent: null, status: "needs_response" });
      expect((await deliver(opened, "stripe-connect")).status).toBe(200);
      expect(await row(opened.id)).toMatchObject({ status: "NEEDS_REVIEW" });
    });

    it("a dispute about a payment that isn't a gift or dues goes to a person at once", async () => {
      const c = await connected();
      charges.set("ch_other", { id: "ch_other", metadata: {} });
      const theirs = c.on("charge.dispute.created", { id: "dp_other", charge: "ch_other", amount: 900, payment_intent: `pi_${tag}_other`, status: "needs_response" });
      expect((await deliver(theirs, "stripe-connect")).status).toBe(200);
      expect(await row(theirs.id)).toMatchObject({ status: "NEEDS_REVIEW" });
    });

    it("a refund we have no record of is flagged; that of a gift or of dues is waited for", async () => {
      const c = await connected();
      const dues = c.on("charge.refunded", { id: "ch_1", payment_intent: `pi_${tag}_r1`, metadata: { paymentType: "pta-volunteer-buyout" } });
      await deliver(dues, "stripe-connect");
      expect(await row(dues.id)).toMatchObject({ status: "NEEDS_REVIEW" });
      // Dues checkouts label only the checkout, so it is looked up.
      const pi = `pi_${tag}_r3`;
      checkoutSessions.set(pi, { metadata: { paymentType: "dues", paymentLinkId: "link" } });
      const labelled = c.on("charge.refunded", { id: "ch_3", payment_intent: pi, metadata: {} });
      expect((await deliver(labelled, "stripe-connect")).status).toBe(500);
      const theirs = c.on("charge.refunded", { id: "ch_4", payment_intent: `pi_${tag}_r4`, metadata: {} });
      await deliver(theirs, "stripe-connect");
      expect(await row(theirs.id)).toMatchObject({ status: "PROCESSED" });
      const gift = c.on("charge.refunded", { id: "ch_2", payment_intent: `pi_${tag}_r2`, metadata: { paymentType: "giving" } });
      expect((await deliver(gift, "stripe-connect")).status).toBe(500);
    });

    it("dues paid, refunded, refunded again and disputed in Stripe change the charge, once each", async () => {
      const c = await connected();
      const member = await prisma.orgMember.create({ data: { organizationId: c.org.id, firstName: "Sam", lastName: "Example" } });
      const account = await prisma.duesAccount.create({ data: { organizationId: c.org.id, memberId: member.id, name: "Dues", frequency: "annual" } });
      const due = await prisma.duesCharge.create({ data: { organizationId: c.org.id, memberId: member.id, duesAccountId: account.id, amountDue: 60, dueDate: new Date("2026-02-01T12:00:00Z") } });
      const link = await prisma.paymentLink.create({ data: { organizationId: c.org.id, slug: `dues-${tag}`, title: "Dues", linkType: "DUES" } });
      const pi = `pi_${tag}_dues`;
      const paid = async () => { const now = await prisma.duesCharge.findUniqueOrThrow({ where: { id: due.id } }); return [now.status, Number(now.amountPaid)]; };

      // The refund arrives before the payment: it waits, and nothing is lost.
      // The checkout began before card dues were switched off for a PTA.
      checkoutSessions.set(pi, { id: `cs_${tag}_dues`, metadata: { paymentType: "dues", paymentLinkId: link.id } });
      charges.set("ch_dues", { id: "ch_dues", refunds: { data: [{ id: `re_${tag}_a`, amount: 1500, status: "succeeded", created: HOUR_AGO }] } });
      const refunded = c.on("charge.refunded", { id: "ch_dues", payment_intent: pi, amount_refunded: 1500, metadata: {} });
      expect((await deliver(refunded, "stripe-connect")).status).toBe(500);
      const checkout = c.on("checkout.session.completed", {
        id: `cs_${tag}_dues`, mode: "payment", payment_status: "paid", amount_total: 6000, currency: "usd", payment_intent: pi,
        metadata: { organizationId: c.org.id, paymentType: "dues", paymentLinkId: link.id, memberId: member.id },
      }, { created: Date.parse("2026-01-01T00:00:00Z") / 1000 });
      expect((await deliver(checkout, "stripe-connect")).status).toBe(200);
      expect(await paid()).toEqual(["PAID", 60]);
      const payment = await prisma.duesPayment.findFirstOrThrow({ where: { memberId: member.id } });
      // 00:00 UTC is 7 pm on 31 December for an organization in New Jersey.
      expect(payment.paymentDate.toISOString()).toBe("2025-12-31T12:00:00.000Z");
      expect((await deliver(refunded, "stripe-connect")).status).toBe(200);
      expect(await paid()).toEqual(["PARTIAL", 45]);

      // The bank refuses the refund afterwards: the family doesn't have the money.
      const refund = { id: `re_${tag}_a`, amount: 1500, payment_intent: pi, created: HOUR_AGO };
      await deliver(c.on("refund.failed", { ...refund, status: "failed", failure_reason: "expired_or_canceled_card" }), "stripe-connect");
      expect(await paid()).toEqual(["PAID", 60]);
      await deliver(c.on("refund.updated", { id: `re_${tag}_b`, amount: 1000, payment_intent: pi, created: HOUR_AGO, status: "succeeded" }), "stripe-connect");
      expect(await paid()).toEqual(["PARTIAL", 50]);
      await deliver(c.on("charge.dispute.created", { id: `dp_${tag}`, amount: 6000, payment_intent: pi, status: "needs_response" }), "stripe-connect");
      expect(await paid()).toEqual(["PARTIAL", 50]);
      const lost = c.on("charge.dispute.closed", { id: `dp_${tag}`, amount: 6000, payment_intent: pi, status: "lost" });
      await deliver(lost, "stripe-connect");
      await deliver({ ...lost, id: `evt_${tag}_again` }, "stripe-connect");
      expect(await paid()).toEqual(["PENDING", 0]);
      const after = await prisma.duesPayment.findUniqueOrThrow({ where: { id: payment.id }, include: { corrections: { orderBy: { createdAt: "asc" } } } });
      expect(Number(after.amount)).toBe(60);
      expect(after.corrections.map((row) => [row.kind, Number(row.amount), Boolean(row.withdrawnAt)])).toEqual([["REFUND", 15, true], ["REFUND", 10, false], ["DISPUTE", 50, false]]);
    });

    it("recovery keeps trying after many failures, at growing intervals", async () => {
      const org = await makeOrg();
      const id = `sub_${tag}_long`;
      stripeTruth.set(id, sub(id, org.id));
      const payload = event("customer.subscription.updated", sub(id, org.id));
      stripeEvents = [payload];
      retrieveFails = 1;
      await deliver(payload);
      const lastTried = (hoursAgo: number) =>
        prisma.stripeWebhookEvent.update({ where: { stripeEventId: payload.id }, data: { attempts: 40, updatedAt: new Date(Date.now() - hoursAgo * 3_600_000) } });
      await lastTried(11);
      expect(await recovery.retryFailedStripeEvents()).toMatchObject({ recovered: 0 });
      await lastTried(13);
      expect(await recovery.retryFailedStripeEvents()).toMatchObject({ recovered: 1 });
    });
  });
});
