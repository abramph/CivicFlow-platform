import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Volunteer payments against a real Postgres: a family can't end up with two
 * payable pages, money that arrives is always credited or put on the review
 * list, and a failed step can be repeated.
 *
 * Stripe is simulated (page states, expiry, idempotency keys, refunds). This
 * doesn't show how Stripe itself behaves.
 *
 *   DATABASE_URL="postgresql://…@localhost:…/disposable" \
 *   PTA_VOLUNTEER_PAYMENT_SAFETY_RUN_DB_INTEGRATION_TEST=1 npx vitest run <this file>
 * Never point this at a shared or production database.
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.PTA_VOLUNTEER_PAYMENT_SAFETY_RUN_DB_INTEGRATION_TEST === "1";

const stripeRef: { current: ReturnType<typeof fakeStripe> | null } = { current: null };
const webhookEvent: { current: unknown } = { current: null };
vi.mock("@/lib/payments/stripe-connect", async (original) => ({
  ...(await original<object>()),
  resolveConnectedAccountForCharges: async () => ({ stripeConnectedAccountId: ACCOUNT, accountMode: "test" }),
  getStripeForMode: async () => stripeRef.current!.api,
}));
vi.mock("@/lib/stripe", async (original) => ({
  ...(await original<object>()),
  getStripe: () => ({ webhooks: { constructEvent: () => webhookEvent.current } }),
}));
vi.mock("@/lib/env", async (original) => {
  const real = await original<{ getServerEnv: () => object }>();
  return {
    ...real,
    getServerEnv: () => ({ ...process.env, NEXTAUTH_URL: "https://example.test", STRIPE_CONNECT_WEBHOOK_SECRET: "simulated" }),
  };
});

const ACCOUNT = `acct_safety_${Date.now()}`;
const FULL = { electionType: "FULL_BUYOUT" as const };
const BUSY = { code: "PTA_VOLUNTEER_CHECKOUT_IN_PROGRESS" };

interface Page {
  id: string;
  url: string;
  status: "open" | "complete" | "expired";
  payment_status: "paid" | "unpaid";
  amount_total: number;
  payment_intent: string | { id: string; status: string } | null;
  metadata: Record<string, string>;
  mode: "payment";
  currency: "usd";
}

function fakeStripe() {
  const pages = new Map<string, Page>();
  const byKey = new Map<string, Page>();
  const refunds: { id: string; payment_intent: string; amount: number; metadata: Record<string, string>; status: string }[] = [];
  const disputes: { id: string; payment_intent: string; amount: number }[] = [];
  const fail = { retrieve: false, create: false, refundAnswer: false, refundList: false, refundRefused: false, accountLost: false };
  const run = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const lost = () => {
    if (fail.accountLost) throw Object.assign(new Error("account no longer connected"), { type: "StripePermissionError", code: "account_invalid", statusCode: 403 });
  };
  const sessions = {
    create: vi.fn(async (params: { line_items: { price_data: { unit_amount: number } }[]; metadata: Record<string, string> }, options: { idempotencyKey?: string }) => {
      if (fail.create) throw new Error("connection lost");
      const known = options.idempotencyKey ? byKey.get(options.idempotencyKey) : undefined;
      if (known) return known;
      const id = `cs_${run}_${pages.size + 1}`;
      const page: Page = {
        id,
        url: `https://checkout.example.test/${id}`,
        status: "open",
        payment_status: "unpaid",
        amount_total: params.line_items[0].price_data.unit_amount,
        payment_intent: null,
        metadata: params.metadata,
        mode: "payment",
        currency: "usd",
      };
      pages.set(id, page);
      if (options.idempotencyKey) byKey.set(options.idempotencyKey, page);
      return page;
    }),
    retrieve: vi.fn(async (id: string) => {
      lost();
      if (fail.retrieve) throw new Error("connection lost");
      const page = pages.get(id);
      if (!page) throw Object.assign(new Error("No such checkout.session"), { code: "resource_missing" });
      return page;
    }),
    expire: vi.fn(async (id: string) => {
      const page = pages.get(id)!;
      if (page.status !== "open") throw new Error("Only open sessions can be expired");
      page.status = "expired";
      return page;
    }),
  };
  const api = {
    checkout: { sessions },
    disputes: { list: vi.fn(async ({ payment_intent }: { payment_intent: string }) => ({ data: disputes.filter((d) => d.payment_intent === payment_intent) })) },
    refunds: {
      list: vi.fn(async ({ payment_intent }: { payment_intent: string }) => {
        lost();
        if (fail.refundList && refunds.length) throw new Error("connection lost");
        return { data: refunds.filter((r) => r.payment_intent === payment_intent) };
      }),
      create: vi.fn(async ({ payment_intent, amount, metadata }: { payment_intent: string; amount: number; metadata: Record<string, string> }) => {
        if (fail.refundRefused) throw Object.assign(new Error("refused"), { statusCode: 400 });
        const refund = { id: `re_${run}_${refunds.length + 1}`, payment_intent, amount, metadata, status: "succeeded" };
        refunds.push(refund);
        if (fail.refundAnswer) throw new Error("connection lost");
        return refund;
      }),
    },
  };
  /** The family pays. Like Stripe, refuses a page that is not open. */
  const pay = (url: string) => {
    const page = [...pages.values()].find((p) => p.url === url)!;
    if (page.status !== "open") throw new Error("This page can no longer be paid");
    Object.assign(page, { status: "complete", payment_status: "paid", payment_intent: `pi_${page.id}` });
    return page;
  };
  const openPages = () => [...pages.values()].filter((p) => p.status === "open");
  return { api, pages, refunds, disputes, fail, pay, openPages };
}

describe.skipIf(!RUN)("volunteer payment safety (real database, simulated Stripe)", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  let orgId: string;
  let periodId: string;
  let actor: { userId: string };
  let householdId: string;
  let stripe: ReturnType<typeof fakeStripe>;

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    const org = await prisma.organization.create({ data: { slug: `pta-safety-${Date.now()}`, name: "Payment Safety Test PTA", primaryVertical: "PTA" } });
    orgId = org.id;
    await prisma.organizationStripeAccount.create({ data: { organizationId: orgId, stripeAccountId: ACCOUNT, accountMode: "test" } });
    const user = await prisma.user.create({ data: { email: `safety-${Date.now()}@example.test`, passwordHash: "not-real" } });
    actor = { userId: user.id };
    const day = 24 * 60 * 60_000;
    const period = await prisma.ptaVolunteerRequirementPeriod.create({
      data: {
        organizationId: orgId,
        name: "Safety period",
        periodType: "SCHOOL_YEAR",
        startsOn: new Date(Date.now() - 30 * day),
        endsOn: new Date(Date.now() + 30 * day),
        timezone: "America/New_York",
        requiredMinutesDefault: 1200,
        status: "ACTIVE",
      },
    });
    periodId = period.id;
    for (const [rateType, amountCents] of [["FULL_BUYOUT", 25_000], ["PER_HOUR", 1_500]] as const) {
      await prisma.ptaVolunteerPricingWindow.create({
        data: {
          organizationId: orgId,
          periodId,
          name: rateType,
          startAt: new Date(Date.now() - 30 * day),
          endAt: new Date(Date.now() + 30 * day),
          timezone: "America/New_York",
          rateType,
          amountCents,
          active: true,
        },
      });
    }
  });

  beforeEach(async () => {
    stripe = stripeRef.current = fakeStripe();
    const household = await prisma.ptaHousehold.create({
      data: { organizationId: orgId, displayName: `Test family ${Math.random()}`, status: "ACTIVE", schoolYear: "2026-2027" },
    });
    householdId = household.id;
  });

  // The daily check looks at every organization, so leave it nothing to repeat.
  afterEach(async () => {
    await prisma?.ptaVolunteerBuyoutPurchase.deleteMany({ where: { organizationId: orgId } });
    await prisma?.ptaVolunteerAssessmentBatch.deleteMany({ where: { organizationId: orgId } });
    await prisma?.pendingPayment.deleteMany({ where: { organizationId: orgId } });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  const lib = () => import("../purchases");
  const assess = () => import("../assessment-payments");
  const start = async (input: Record<string, unknown> = FULL) =>
    (await lib()).createVolunteerBuyoutCheckout(orgId, periodId, householdId, input as typeof FULL, actor);
  const purchases = () => prisma.ptaVolunteerBuyoutPurchase.findMany({ where: { householdId }, orderBy: { createdAt: "asc" } });
  const flags = () => prisma.ptaVolunteerReviewFlag.findMany({ where: { householdId } });
  const ledger = (entryType: string) => prisma.ptaVolunteerLedgerEntry.findMany({ where: { householdId, entryType } });
  const minutes = async () => (await (await import("../ledger")).getHouseholdLedgerTotals(orgId, periodId, householdId)).purchasedMinutes;
  const amounts = (page: Page) => ({ amountTotalCents: page.amount_total, providerPaymentIntentId: page.payment_intent as string, providerSessionId: page.id, stripeConnectedAccountId: ACCOUNT, organizationId: orgId });
  const recordPurchase = async (page: Page) => (await lib()).recordVolunteerBuyoutPurchase({ ...amounts(page), purchaseId: page.metadata.buyoutPurchaseId });
  const recordCharge = async (page: Page) => (await assess()).recordVolunteerAssessmentPayment({ ...amounts(page), chargeId: page.metadata.assessmentChargeId });
  const deliver = async (page: Page, id = `evt_${page.id}`, type = "checkout.session.completed") => {
    webhookEvent.current = { id, type, account: ACCOUNT, data: { object: page } };
    const { POST } = await import("@/app/api/webhooks/stripe-connect/route");
    return POST(new Request("https://example.test/api/webhooks/stripe-connect", { method: "POST", headers: { "stripe-signature": "simulated" }, body: "{}" }));
  };
  const newCharge = async (amountCents = 6_000) => {
    const batch = await prisma.ptaVolunteerAssessmentBatch.create({ data: { organizationId: orgId, requirementPeriodId: periodId, rateCents: 1_500, status: "POSTED" } });
    const line = await prisma.ptaVolunteerAssessmentLine.create({
      data: { organizationId: orgId, batchId: batch.id, householdId, adjustedRequiredMinutes: 1200, verifiedMinutes: 960, purchasedMinutes: 0, creditMinutes: 0, waivedMinutes: 0, remainingMinutes: 240, assessmentCents: amountCents },
    });
    return prisma.ptaVolunteerAssessmentCharge.create({ data: { organizationId: orgId, requirementPeriodId: periodId, householdId, batchId: batch.id, lineId: line.id, amountCents } });
  };
  const charge = (id: string) => prisma.ptaVolunteerAssessmentCharge.findUniqueOrThrow({ where: { id } });
  const startCharge = async (id: string, options = {}) => (await assess()).createVolunteerAssessmentCheckout(orgId, id, householdId, actor, options);

  describe("buying out hours", () => {
    it("closes the old page when the family changes the number of hours", async () => {
      const first = await start({ electionType: "PARTIAL_BUYOUT", hoursElectedMinutes: 120 });
      const second = await start({ electionType: "PARTIAL_BUYOUT", hoursElectedMinutes: 300 });
      expect(second.url).not.toBe(first.url);
      expect(stripe.openPages().map((p) => p.url)).toEqual([second.url]);
      expect(() => stripe.pay(first.url)).toThrow();
    });

    it("makes no second page while Stripe can't say what happened to the first", async () => {
      await start();
      stripe.fail.retrieve = true;
      await expect(start()).rejects.toMatchObject(BUSY);
      expect(stripe.pages.size).toBe(1);
      expect((await purchases()).map((p: { status: string }) => p.status)).toEqual(["PENDING"]);
    });

    it("credits a paid page whose message hasn't arrived, instead of offering another", async () => {
      const { url } = await start();
      stripe.pay(url);
      await expect(start()).rejects.toMatchObject(BUSY);
      expect(stripe.pages.size).toBe(1);
      expect(await minutes()).toBe(1200);
    });

    it("waits for a bank payment, and lets the family try again once it has failed", async () => {
      const { url } = await start();
      const page = [...stripe.pages.values()].find((p) => p.url === url)!;
      page.status = "complete";
      await expect(start()).rejects.toMatchObject(BUSY);
      expect(stripe.pages.size).toBe(1);

      await deliver(page, `evt_fail_${page.id}`, "checkout.session.async_payment_failed");
      expect((await start()).url).not.toBe(url);
    });

    it("credits a replaced purchase that was paid all the same", async () => {
      const { url } = await start();
      await prisma.ptaVolunteerBuyoutPurchase.updateMany({ where: { householdId }, data: { status: "FAILED" } });
      expect(await recordPurchase(stripe.pay(url))).toEqual({ outcome: "RECORDED" });
      expect(await minutes()).toBe(1200);
      expect(await flags()).toHaveLength(0);
    });

    it("credits a second payment and asks an officer to look at it", async () => {
      const first = await start();
      const page = stripe.pay(first.url);
      await prisma.ptaVolunteerBuyoutPurchase.updateMany({ where: { householdId }, data: { status: "FAILED" } });
      const second = await start();
      await recordPurchase(stripe.pay(second.url));
      await recordPurchase(page);
      expect((await ledger("PAYMENT_ELECTRONIC"))).toHaveLength(2);
      expect((await flags()).map((f: { flagType: string }) => f.flagType)).toEqual(["PAYMENT_NEEDS_REVIEW"]);
      await recordPurchase(page);
      expect((await ledger("PAYMENT_ELECTRONIC"))).toHaveLength(2);
      expect(await flags()).toHaveLength(1);
    });

    it("puts a wrong amount on the review list and credits nothing", async () => {
      const page = stripe.pay((await start()).url);
      page.amount_total = 100;
      expect((await deliver(page)).status).toBe(200);
      expect(await minutes()).toBe(0);
      expect(await flags()).toHaveLength(1);
    });

    it("saves the payment and the hours together, or neither", async () => {
      const page = stripe.pay((await start()).url);
      await withBrokenLedger(async () => {
        await expect(recordPurchase(page)).rejects.toThrow();
        expect((await purchases())[0].status).toBe("PENDING");
      });
      expect(await recordPurchase(page)).toEqual({ outcome: "RECORDED" });
      expect(await minutes()).toBe(1200);
    });

    it("accepts Stripe's second try after the first one failed", async () => {
      const page = stripe.pay((await start()).url);
      await withBrokenLedger(async () => expect((await deliver(page)).status).toBe(500));
      expect((await deliver(page)).status).toBe(200);
      expect(await minutes()).toBe(1200);
      expect(await (await deliver(page)).json()).toMatchObject({ duplicate: true });
      expect((await ledger("PURCHASE"))).toHaveLength(1);
    });

    it("lets the family try again straight away when Stripe made no page", async () => {
      stripe.fail.create = true;
      await expect(start()).rejects.toThrow("connection lost");
      stripe.fail.create = false;
      await expect(start()).resolves.toHaveProperty("url");
    });

    it("records a cheque once when the button is pressed five times, and closes the open page", async () => {
      const { url } = await start();
      const { recordOfflineVolunteerBuyoutPurchase } = await lib();
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () => recordOfflineVolunteerBuyoutPurchase(orgId, periodId, householdId, { ...FULL, paymentMethod: "CHECK" }, actor))
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(await minutes()).toBe(1200);
      expect(() => stripe.pay(url)).toThrow();
    });

    it("doesn't record a cheque on top of an online payment", async () => {
      stripe.pay((await start()).url);
      const { recordOfflineVolunteerBuyoutPurchase } = await lib();
      await expect(recordOfflineVolunteerBuyoutPurchase(orgId, periodId, householdId, { ...FULL, paymentMethod: "CHECK" }, actor)).rejects.toMatchObject(BUSY);
      expect(await minutes()).toBe(1200);
    });

    it("leaves one payable page when ten requests choose different hours", async () => {
      await Promise.allSettled(Array.from({ length: 10 }, (_, i) => start({ electionType: "PARTIAL_BUYOUT", hoursElectedMinutes: 60 * (i + 1) })));
      expect(stripe.openPages().length).toBeLessThanOrEqual(1);
      expect((await purchases()).filter((p: { status: string }) => p.status === "PENDING").length).toBeLessThanOrEqual(1);
    });
  });

  describe("buying out hours: less common cases", () => {
    const cheque = async (input: object = FULL, reference?: string) =>
      (await lib()).recordOfflineVolunteerBuyoutPurchase(orgId, periodId, householdId, { ...(input as typeof FULL), paymentMethod: "CHECK", reference }, actor);
    const FIVE = { electionType: "PARTIAL_BUYOUT", hoursElectedMinutes: 300 };

    it("doesn't record the same cheque again after a lost answer, but takes a different one", async () => {
      await cheque(FIVE, "101");
      await expect(cheque(FIVE, "101")).rejects.toMatchObject(BUSY);
      expect(await minutes()).toBe(300);
      await cheque(FIVE, "102");
      expect(await minutes()).toBe(600);
    });

    it("doesn't question a normal full buyout by a family that already has some hours", async () => {
      await cheque(FIVE, "101");
      await recordPurchase(stripe.pay((await start()).url));
      expect(await flags()).toHaveLength(0);
    });

    it("lets the family pay again when Stripe says the bank payment failed, even if its message never came", async () => {
      const { url } = await start();
      const page = [...stripe.pages.values()][0];
      Object.assign(page, { status: "complete", payment_intent: { id: "pi_x", status: "requires_payment_method" } });
      expect((await start()).url).not.toBe(url);
    });

    it("closes a page that was still being made when a cheque was recorded", async () => {
      const create = stripe.api.checkout.sessions.create.getMockImplementation()!;
      stripe.api.checkout.sessions.create.mockImplementationOnce(async (...args) => {
        const [row] = await purchases();
        const { recordVolunteerBuyoutPurchase } = await lib();
        // An older page of this family is credited at this very moment.
        const old = await prisma.ptaVolunteerBuyoutPurchase.create({
          data: { ...row, id: undefined, createdAt: undefined, updatedAt: undefined, status: "FAILED" },
        });
        await recordVolunteerBuyoutPurchase({
          organizationId: orgId, purchaseId: old.id, amountTotalCents: old.totalCents, stripeConnectedAccountId: ACCOUNT,
          providerPaymentIntentId: `pi_old_${old.id}`, providerSessionId: `cs_old_${old.id}`,
        });
        return create(...args);
      });
      await expect(start()).rejects.toMatchObject(BUSY);
      expect(stripe.openPages()).toHaveLength(0);
    });

    it("doesn't sell hours that were already billed", async () => {
      await newCharge();
      await expect(start()).rejects.toMatchObject({ code: "PTA_VALIDATION_ERROR" });
      expect(stripe.pages.size).toBe(0);
    });

    it("puts a payment in another currency on the review list", async () => {
      const page = stripe.pay((await start()).url);
      await deliver({ ...page, currency: "eur" } as never);
      expect(await minutes()).toBe(0);
      expect(await flags()).toHaveLength(1);
    });
  });

  describe("refunds", () => {
    const refund = async (id: string, seen = 0) => {
      const { refundPurchasedHours } = await import("../corrections");
      return refundPurchasedHours(orgId, id, { refundMinutes: 600, refundAmountCents: 12_500, refundedSoFarCents: seen, reason: "test" }, actor);
    };

    it("refunds once when the button is pressed three times", async () => {
      await recordPurchase(stripe.pay((await start()).url));
      const [{ id }] = await purchases();
      await Promise.allSettled([refund(id), refund(id), refund(id)]);
      expect(stripe.refunds).toHaveLength(1);
    });

    const refunded = async () => {
      await recordPurchase(stripe.pay((await start()).url));
      return (await purchases())[0].id as string;
    };

    it("refuses a second press that starts after the first one finished", async () => {
      const id = await refunded();
      await refund(id);
      await expect(refund(id)).rejects.toMatchObject(BUSY);
      expect(stripe.refunds).toHaveLength(1);
      await refund(id, 12_500);
      expect(stripe.refunds).toHaveLength(2);
      expect(await minutes()).toBe(0);
    });

    it("finishes the refund when Stripe's answer was lost but the refund is there", async () => {
      const id = await refunded();
      stripe.fail.refundAnswer = true;
      await refund(id);
      expect(stripe.refunds).toHaveLength(1);
      expect(await minutes()).toBe(600);
    });

    it("asks an officer when nobody can tell whether the refund was sent, and doesn't send another", async () => {
      const id = await refunded();
      stripe.fail.refundAnswer = stripe.fail.refundList = true;
      await expect(refund(id)).rejects.toThrow();
      expect(await flags()).toHaveLength(1);
      stripe.fail.refundAnswer = stripe.fail.refundList = false;
      await expect(refund(id)).rejects.toMatchObject(BUSY);
      expect(stripe.refunds).toHaveLength(1);
    });

    it("leaves everything as it was when Stripe refuses", async () => {
      const id = await refunded();
      stripe.fail.refundRefused = true;
      await expect(refund(id)).rejects.toThrow("refused");
      expect((await purchases())[0]).toMatchObject({ status: "COMPLETED", refundedMinutes: 0, refundedAmountCents: 0 });
      expect(await flags()).toHaveLength(0);
    });

    it("asks an officer when Stripe refunded but the hours could not be taken back", async () => {
      const id = await refunded();
      await withBrokenLedger(async () => void (await expect(refund(id)).rejects.toThrow()));
      expect(await flags()).toHaveLength(1);
      expect(stripe.refunds).toHaveLength(1);
    });

    it("the daily check finds a refund that stopped halfway", async () => {
      const id = await refunded();
      await prisma.ptaVolunteerBuyoutPurchase.update({ where: { id }, data: { refundedAmountCents: 12_500, refundedMinutes: 600 } });
      const { checkVolunteerPayments } = await import("../payment-check");
      await checkVolunteerPayments(Date.now() + 2 * 60 * 60_000);
      await checkVolunteerPayments(Date.now() + 2 * 60 * 60_000);
      expect(await flags()).toHaveLength(1);
    });

    it("tells officers when a recorded refund fails later, by message or by the daily check", async () => {
      const page = stripe.pay((await start()).url);
      await recordPurchase(page);
      const { refundPurchasedHours } = await import("../corrections");
      await refundPurchasedHours(orgId, (await purchases())[0].id, { refundMinutes: 1200, refundAmountCents: 25_000, refundedSoFarCents: 0, reason: "moved away" }, actor);
      const refund = stripe.refunds.at(-1)!;
      refund.status = "failed";
      const { checkVolunteerPayments } = await import("../payment-check");
      await checkVolunteerPayments();
      await deliver(refund as never, `evt_failed_${refund.id}`, "refund.failed");
      const failed = (await flags()).filter((f: { sourceType: string }) => f.sourceType === "stripeRefundFailed");
      expect(failed).toHaveLength(1);
      expect(failed[0].description).toMatch(/didn't get the money/);
      expect(stripe.refunds).toHaveLength(1);
    });

    it("finds a refund made in Stripe and a dispute whose messages never arrived, once each", async () => {
      const page = stripe.pay((await start()).url);
      await recordPurchase(page);
      stripe.refunds.push({ id: `re_direct_${page.id}`, payment_intent: page.payment_intent as string, amount: 5_000, metadata: {}, status: "succeeded" });
      stripe.disputes.push({ id: `dp_late_${page.id}`, payment_intent: page.payment_intent as string, amount: 25_000 });
      const { checkVolunteerPayments } = await import("../payment-check");
      await checkVolunteerPayments();
      await checkVolunteerPayments();
      expect((await flags()).map((f: { sourceType: string }) => f.sourceType).sort()).toEqual(["stripeDispute", "stripeRefund"]);
    });

    it("puts a returned bank payment or card dispute on the review list", async () => {
      await refunded();
      const page = [...stripe.pages.values()][0];
      await deliver({ id: `dp_${page.id}`, payment_intent: page.payment_intent, amount: 25_000 } as never, `evt_dp_${page.id}`, "charge.dispute.created");
      expect(await flags()).toHaveLength(1);
    });

    it("puts a refund made in Stripe itself on the review list", async () => {
      const page = stripe.pay((await start()).url);
      await recordPurchase(page);
      const object = { id: `ch_${page.id}`, payment_intent: page.payment_intent, amount_refunded: 5_000, metadata: {} };
      await deliver(object as never, `evt_refund_${page.id}`, "charge.refunded");
      expect(await flags()).toHaveLength(1);
    });
  });

  describe("paying for leftover hours", () => {
    it("returns to the open page instead of making another", async () => {
      const { id } = await newCharge();
      const first = await startCharge(id);
      expect((await startCharge(id)).url).toBe(first.url);
      expect(stripe.pages.size).toBe(1);
    });

    it("leaves one payable page when ten requests arrive together", async () => {
      const { id } = await newCharge();
      await Promise.allSettled(Array.from({ length: 10 }, () => startCharge(id)));
      expect(stripe.openPages()).toHaveLength(1);
      await recordCharge(stripe.pay(stripe.openPages()[0].url));
      expect((await charge(id)).status).toBe("PAID");
    });

    it("accepts a payment that includes the processing cost", async () => {
      const { id } = await newCharge();
      const page = stripe.pay((await startCharge(id)).url);
      await prisma.pendingPayment.update({ where: { stripeSessionId: page.id }, data: { processingCostCents: 210, totalCents: 6_210 } });
      page.amount_total = 6_210;
      expect((await deliver(page)).status).toBe(200);
      expect(await charge(id)).toMatchObject({ status: "PAID", amountPaidCents: 6_000 });
      expect((await ledger("PAYMENT_ELECTRONIC"))[0].amountCents).toBe(6_000);
    });

    it("asks an officer to look at a payment for a charge already paid another way", async () => {
      const { id } = await newCharge();
      const page = stripe.pay((await startCharge(id)).url);
      await prisma.ptaVolunteerAssessmentCharge.update({ where: { id }, data: { status: "PAID", amountPaidCents: 6_000, paymentMethod: "CHECK" } });
      await deliver(page);
      expect(await flags()).toHaveLength(1);
      expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength(0);
    });

    it("records a cheque once when the button is pressed five times, and closes the open page", async () => {
      const { id } = await newCharge();
      const { url } = await startCharge(id);
      const { recordOfflineVolunteerAssessmentPayment } = await assess();
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () => recordOfflineVolunteerAssessmentPayment(orgId, id, { paymentMethod: "CHECK" } as never, actor as never))
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(await ledger("PAYMENT_OFFLINE")).toHaveLength(1);
      expect(() => stripe.pay(url)).toThrow();
    });

    it("saves the payment and the ledger line together, or neither", async () => {
      const { id } = await newCharge();
      const page = stripe.pay((await startCharge(id)).url);
      await withBrokenLedger(async () => expect((await deliver(page)).status).toBe(500));
      expect((await charge(id)).status).toBe("PENDING");
      expect((await deliver(page)).status).toBe(200);
      expect((await charge(id)).status).toBe("PAID");
      expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength(1);
    });
  });

  describe("when the Stripe account was disconnected", () => {
    const recovery = () => import("../payment-recovery");
    const check = async (hoursLater = 3) => (await import("../payment-check")).checkVolunteerPayments(Date.now() + hoursLater * 60 * 60_000);
    const list = async () => {
      const all = await (await recovery()).listVolunteerPayments(orgId, periodId, Date.now() + 3 * 60 * 60_000);
      const family = (await prisma.ptaHousehold.findUniqueOrThrow({ where: { id: householdId } })).displayName;
      return { toSettle: all.toSettle.filter((p) => p.family === family), refunds: all.unfinishedRefunds.filter((p) => p.family === family) };
    };
    const evidence = "Looked in the school's own Stripe dashboard";
    const age = (id: string, hours: number) => {
      const createdAt = new Date(Date.now() - hours * 60 * 60_000);
      return Promise.all([
        prisma.ptaVolunteerBuyoutPurchase.updateMany({ where: { id }, data: { createdAt } }),
        prisma.pendingPayment.updateMany({ where: { organizationId: orgId, stripeSessionId: { in: [...stripe.pages.keys()] } }, data: { createdAt } }),
      ]);
    };
    const stranded = async (hours = 3) => {
      const { url } = await start();
      const [{ id }] = await purchases();
      await age(id, hours);
      return { id: id as string, url };
    };

    it("tells officers, takes no second payment, and changes nothing by itself", async () => {
      const { id } = await stranded();
      stripe.fail.accountLost = true;
      await expect(start()).rejects.toThrow(/no longer connected/);
      const { recordOfflineVolunteerBuyoutPurchase } = await lib();
      await expect(recordOfflineVolunteerBuyoutPurchase(orgId, periodId, householdId, { ...FULL, paymentMethod: "CHECK" }, actor)).rejects.toThrow(/no longer connected/);
      await check();
      await check();
      expect((await purchases()).map((p: { id: string; status: string }) => [p.id, p.status])).toEqual([[id, "PENDING"]]);
      expect(await flags()).toHaveLength(1);
      expect((await list()).toSettle).toMatchObject([{ id, state: "ACCOUNT_LOST" }]);
    });

    it("lets the family pay again after an officer confirms it was not paid", async () => {
      const { id } = await stranded();
      stripe.fail.accountLost = true;
      const { settlePayment } = await recovery();
      expect(await settlePayment(orgId, { kind: "purchase", id, outcome: "NOT_PAID", evidence }, actor)).toEqual({ settledBy: "officer", result: "NOT_PAID" });
      const { recordOfflineVolunteerBuyoutPurchase } = await lib();
      await recordOfflineVolunteerBuyoutPurchase(orgId, periodId, householdId, { ...FULL, paymentMethod: "CHECK" }, actor);
      expect(await minutes()).toBe(1200);
      const event = await prisma.auditEvent.findFirst({ where: { organizationId: orgId, action: "pta.volunteer_hours.payment_settled", resourceId: id } });
      expect(event.after).toMatchObject({ settledBy: "officer", evidence });
    });

    it("still credits and flags the payment if that answer turns out to be wrong", async () => {
      const { id, url } = await stranded();
      stripe.pay(url);
      stripe.fail.accountLost = true;
      const { settlePayment } = await recovery();
      await settlePayment(orgId, { kind: "purchase", id, outcome: "NOT_PAID", evidence }, actor);
      const { recordOfflineVolunteerBuyoutPurchase } = await lib();
      await recordOfflineVolunteerBuyoutPurchase(orgId, periodId, householdId, { ...FULL, paymentMethod: "CHECK" }, actor);
      stripe.fail.accountLost = false;
      await check();
      expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength(1);
      expect((await flags()).filter((f: { status: string }) => f.status === "OPEN")).toHaveLength(1);
    });

    it("credits a payment an officer found, once, and only with its own payment ID", async () => {
      const { id } = await stranded();
      stripe.fail.accountLost = true;
      const { settlePayment } = await recovery();
      const paid = (stripePaymentId?: string) => settlePayment(orgId, { kind: "purchase", id, outcome: "PAID", evidence, stripePaymentId }, actor);
      await expect(paid()).rejects.toThrow(/payment ID/);
      const paymentId = `pi_found${householdId}`;
      expect(await paid(paymentId)).toEqual({ settledBy: "officer", result: "PAID" });
      await expect(paid(paymentId)).rejects.toThrow();
      expect(await minutes()).toBe(1200);
      expect((await list()).toSettle).toHaveLength(0);
    });

    it("believes Stripe, not the officer, whenever Stripe can answer", async () => {
      const { id, url } = await stranded();
      stripe.pay(url);
      const { settlePayment } = await recovery();
      expect(await settlePayment(orgId, { kind: "purchase", id, outcome: "NOT_PAID", evidence }, actor)).toEqual({ settledBy: "stripe", result: "PAID" });
      expect(await minutes()).toBe(1200);
    });

    it("settles nothing while Stripe is only briefly unreachable", async () => {
      const { id } = await stranded();
      stripe.fail.retrieve = true;
      const { settlePayment } = await recovery();
      await expect(settlePayment(orgId, { kind: "purchase", id, outcome: "NOT_PAID", evidence }, actor)).rejects.toMatchObject(BUSY);
      expect((await purchases())[0].status).toBe("PENDING");
    });

    it("waits while the page may still be open, and two weeks for a bank payment", async () => {
      const { settlePayment } = await recovery();
      const recent = await stranded(0);
      stripe.fail.accountLost = true;
      const notPaid = () => settlePayment(orgId, { kind: "purchase", id: recent.id, outcome: "NOT_PAID", evidence }, actor);
      await expect(notPaid()).rejects.toThrow(/may still be open/);
      await prisma.pendingPayment.updateMany({ where: { stripeSessionId: { in: [...stripe.pages.keys()] } }, data: { status: "PROCESSING" } });
      await age(recent.id, 5 * 24);
      await expect(notPaid()).rejects.toThrow(/bank payment can still arrive/);
      await age(recent.id, 15 * 24);
      await expect(notPaid()).resolves.toMatchObject({ result: "NOT_PAID" });
    });

    it("refuses an officer of the same family, another organization, and an empty explanation", async () => {
      const { id } = await stranded();
      stripe.fail.accountLost = true;
      const { settlePayment } = await recovery();
      const parent = await prisma.user.create({ data: { email: `parent-${householdId}@example.test`, passwordHash: "not-real" } });
      await prisma.ptaHouseholdAdult.create({ data: { organizationId: orgId, householdId, userId: parent.id, name: "Test Parent" } });
      const input = { kind: "purchase" as const, id, outcome: "NOT_PAID" as const, evidence };
      await expect(settlePayment(orgId, input, { userId: parent.id })).rejects.toMatchObject({ code: "PTA_SELF_APPROVAL_FORBIDDEN" });
      await expect(settlePayment("another-org", input, actor)).rejects.toThrow();
      await expect(settlePayment(orgId, { ...input, evidence: "  ok  " }, actor)).rejects.toThrow(/Describe/);
      expect((await purchases())[0].status).toBe("PENDING");
    });

    it("does the same for a charge for leftover hours", async () => {
      const { id } = await newCharge();
      await startCharge(id);
      await age(id, 3);
      stripe.fail.accountLost = true;
      await expect(startCharge(id)).rejects.toThrow(/no longer connected/);
      const { settlePayment } = await recovery();
      await settlePayment(orgId, { kind: "charge", id, outcome: "NOT_PAID", evidence }, actor);
      const { recordOfflineVolunteerAssessmentPayment } = await assess();
      await recordOfflineVolunteerAssessmentPayment(orgId, id, { paymentMethod: "CHECK" }, actor);
      expect((await charge(id)).status).toBe("PAID");
    });

    it("finishes or cancels a halfway refund, and records one made in Stripe itself", async () => {
      const { settleRefund } = await recovery();
      await recordPurchase(stripe.pay((await start()).url));
      const [{ id }] = await purchases();
      const halfway = () => prisma.ptaVolunteerBuyoutPurchase.update({ where: { id }, data: { refundedAmountCents: 12_500, refundedMinutes: 600 } });
      await halfway();
      expect((await list()).refunds).toMatchObject([{ purchaseId: id, cents: 12_500, minutes: 600 }]);
      await settleRefund(orgId, { purchaseId: id, outcome: "NOT_SENT", evidence }, actor);
      expect((await purchases())[0]).toMatchObject({ refundedAmountCents: 0, refundedMinutes: 0, status: "COMPLETED" });

      await halfway();
      const pi = (await purchases())[0].providerPaymentIntentId;
      const made = (n: number) => ({ id: `re_made${n}${householdId}`, payment_intent: pi, amount: 12_500, metadata: {}, status: "succeeded" });
      stripe.refunds.push(made(1));
      await expect(settleRefund(orgId, { purchaseId: id, outcome: "NOT_SENT", evidence }, actor)).rejects.toThrow(/was sent/);
      await settleRefund(orgId, { purchaseId: id, outcome: "SENT", evidence, stripeRefundId: made(1).id }, actor);
      expect(await minutes()).toBe(600);

      stripe.refunds.push(made(2));
      const direct = { purchaseId: id, outcome: "SENT" as const, evidence, refundMinutes: 600, refundAmountCents: 12_500 };
      await expect(settleRefund(orgId, { ...direct, stripeRefundId: made(1).id }, actor)).rejects.toThrow(/already recorded/);
      await settleRefund(orgId, { ...direct, stripeRefundId: made(2).id }, actor);
      expect(await minutes()).toBe(0);
      expect((await purchases())[0].status).toBe("REFUNDED");
      expect((await list()).refunds).toHaveLength(0);
    });
  });

  it("two daily checks at the same time, or one after a stopped one, credit once", async () => {
    const page = stripe.pay((await start()).url);
    const { checkVolunteerPayments } = await import("../payment-check");
    const later = Date.now() + 2 * 60 * 60_000;
    await withBrokenLedger(async () => expect((await checkVolunteerPayments(later)).failed).toBeGreaterThan(0));
    await Promise.all([checkVolunteerPayments(later), checkVolunteerPayments(later), recordPurchase(page)]);
    expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength(1);
    expect(await minutes()).toBe(1200);
  });

  it("a cheque entered by mistake can be reversed and entered again, with its history kept", async () => {
    const { recordOfflineVolunteerBuyoutPurchase } = await lib();
    const { refundPurchasedHours } = await import("../corrections");
    const enter = (hoursElectedMinutes: number) =>
      recordOfflineVolunteerBuyoutPurchase(orgId, periodId, householdId, { electionType: "PARTIAL_BUYOUT", hoursElectedMinutes, paymentMethod: "CHECK", reference: "77" }, actor);
    const wrong = await enter(600);
    await refundPurchasedHours(orgId, wrong.id, { refundMinutes: 600, refundAmountCents: wrong.totalCents, refundedSoFarCents: 0, reason: "entered by mistake" }, actor);
    expect(await minutes()).toBe(0);
    await enter(600);
    expect(await minutes()).toBe(600);
    expect((await purchases()).map((p: { status: string }) => p.status)).toEqual(["REFUNDED", "COMPLETED"]);
    const actions = (await prisma.auditEvent.findMany({ where: { organizationId: orgId, resourceId: wrong.id } })).map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["pta.volunteer_hours.offline_purchase_recorded", "pta.volunteer_hours.purchase_refunded"]));
  });

  it("the daily check credits paid pages, closes expired ones, and changes nothing the second time", async () => {
    const buyout = stripe.pay((await start()).url);
    const { id } = await newCharge();
    stripe.pay((await startCharge(id)).url);
    const { checkVolunteerPayments } = await import("../payment-check");
    const later = Date.now() + 2 * 60 * 60_000;
    expect(await checkVolunteerPayments(later)).toMatchObject({ credited: 2 });
    expect((await purchases()).find((p: { id: string }) => p.id === buyout.metadata.buyoutPurchaseId).status).toBe("COMPLETED");
    expect((await charge(id)).status).toBe("PAID");
    expect(await checkVolunteerPayments(later)).toMatchObject({ credited: 0 });
    expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength(2);
  });

  it("the daily check credits a charge when the server stopped between two steps", async () => {
    const { id } = await newCharge();
    const page = stripe.pay((await startCharge(id)).url);
    await prisma.pendingPayment.update({ where: { stripeSessionId: page.id }, data: { status: "COMPLETED" } });
    const { checkVolunteerPayments } = await import("../payment-check");
    await checkVolunteerPayments(Date.now() + 2 * 60 * 60_000);
    expect((await charge(id)).status).toBe("PAID");
  });

  it("the daily check reads past the first 200 rows", async () => {
    const page = stripe.pay((await start()).url);
    const [row] = await purchases();
    await prisma.ptaVolunteerBuyoutPurchase.createMany({
      data: Array.from({ length: 250 }, (_, i) => ({ ...row, id: `a_${row.id}_${i}`, status: "FAILED", providerSessionId: `gone_${row.id}_${i}`, pendingPaymentId: null })),
    });
    const { checkVolunteerPayments } = await import("../payment-check");
    await checkVolunteerPayments(Date.now() + 2 * 60 * 60_000);
    expect((await purchases()).find((p: { id: string }) => p.id === page.metadata.buyoutPurchaseId).status).toBe("COMPLETED");
  });

  /** Makes every new ledger line for this family fail, as a crash or a full disk would. */
  async function withBrokenLedger(work: () => Promise<void>) {
    const name = `no_ledger_${householdId}`;
    await prisma.$executeRawUnsafe(`ALTER TABLE "PtaVolunteerLedgerEntry" ADD CONSTRAINT "${name}" CHECK ("householdId" <> '${householdId}') NOT VALID`);
    try {
      await work();
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE "PtaVolunteerLedgerEntry" DROP CONSTRAINT "${name}"`);
    }
  }
});
