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
  resolveConnectedAccountForCharges: async (organizationId: string) => ({ stripeConnectedAccountId: accountOf.get(organizationId) ?? ACCOUNT, accountMode: "test" }),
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
    isPtaVolunteerHoursPlatformEnabled: () => switches.platform,
    isPtaVolunteerHoursOrgAllowed: (organizationId: string) => !switches.blocked.has(organizationId),
  };
});

const ACCOUNT = `acct_safety_${Date.now()}`;
/** The platform switch, and organizations left off the pilot list. */
const switches = { platform: true, blocked: new Set<string>() };
/** Other organizations' own Stripe accounts. */
const accountOf = new Map<string, string>();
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
  const fail = { retrieve: false, create: false, refundAnswer: false, refundList: false, refundRefused: false, accountLost: false, lostAccounts: new Set<string>() };
  const run = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const lost = (options?: { stripeAccount?: string }) => {
    if (fail.accountLost || (options?.stripeAccount && fail.lostAccounts.has(options.stripeAccount))) throw Object.assign(new Error("account no longer connected"), { type: "StripePermissionError", code: "account_invalid", statusCode: 403 });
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
    retrieve: vi.fn(async (id: string, _params?: object, options?: { stripeAccount?: string }) => {
      lost(options);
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
      list: vi.fn(async ({ payment_intent }: { payment_intent: string }, options?: { stripeAccount?: string }) => {
        lost(options);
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
  /** A second authorized officer, who approves answers Stripe can't confirm. */
  let checker: { userId: string };
  let householdId: string;
  let stripe: ReturnType<typeof fakeStripe>;
  const EXPLAIN = "The dashboard shows it clearly, with the same amount and date";
  type Recovery = typeof import("../payment-recovery");
  /** The officers' answer, approved by a second officer when Stripe can't confirm it. */
  const withTwoOfficers = (m: Recovery) => {
    const approved = async <T,>(organizationId: string, result: T | { result: "AWAITING_APPROVAL"; resolutionId: string }) =>
      (result as { result?: string }).result === "AWAITING_APPROVAL"
        ? m.decidePaymentResolution(organizationId, (result as { resolutionId: string }).resolutionId, "APPROVE", null, checker)
        : result;
    return {
      ...m,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      settlePayment: async (o: string, input: Parameters<Recovery["settlePayment"]>[1], who: { userId: string }): Promise<any> =>
        approved(o, await m.settlePayment(o, { explanation: EXPLAIN, ...input }, who)),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      settleRefund: async (o: string, input: Parameters<Recovery["settleRefund"]>[1], who: { userId: string }): Promise<any> =>
        approved(o, await m.settleRefund(o, { explanation: EXPLAIN, ...input }, who)),
    };
  };

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    const org = await prisma.organization.create({ data: { slug: `pta-safety-${Date.now()}`, name: "Payment Safety Test PTA", primaryVertical: "PTA" } });
    orgId = org.id;
    await prisma.organizationStripeAccount.create({ data: { organizationId: orgId, stripeAccountId: ACCOUNT, accountMode: "test" } });
    const user = await prisma.user.create({ data: { email: `safety-${Date.now()}@example.test`, passwordHash: "not-real" } });
    actor = { userId: user.id };
    const second = await prisma.user.create({ data: { email: `safety-checker-${Date.now()}@example.test`, passwordHash: "not-real" } });
    checker = { userId: second.id };
    await prisma.organizationMembership.createMany({
      data: [
        { organizationId: orgId, userId: user.id, role: "FINANCE" },
        { organizationId: orgId, userId: second.id, role: "FINANCE" },
      ],
    });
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
    const recovery = () => import("../payment-recovery").then(withTwoOfficers);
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
      await expect(notPaid()).rejects.toThrow(/bank payment for this is still processing/);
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
      const halfway = () => stoppedHalfway(id);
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

  describe("two officers for an answer Stripe can't confirm", () => {
    const raw = () => import("../payment-recovery");
    const evidence = "Looked in the school's own Stripe dashboard";
    const officer = async (role = "FINANCE", organizationId = orgId, status = "active") => {
      const user = await prisma.user.create({ data: { email: `officer-${Math.random()}@example.test`, passwordHash: "not-real" } });
      await prisma.organizationMembership.create({ data: { organizationId, userId: user.id, role, status } });
      return { userId: user.id as string };
    };
    const back = (hours: number) => new Date(Date.now() - hours * 60 * 60_000);
    const stranded = async () => {
      const { url } = await start();
      const [{ id }] = await purchases();
      await prisma.ptaVolunteerBuyoutPurchase.updateMany({ where: { id }, data: { createdAt: back(3) } });
      await prisma.pendingPayment.updateMany({ where: { organizationId: orgId, stripeSessionId: { in: [...stripe.pages.keys()] } }, data: { createdAt: back(3) } });
      stripe.fail.accountLost = true;
      return { id: id as string, url };
    };
    const paid = (id: string, kind: "purchase" | "charge" = "purchase") => ({
      kind,
      id,
      outcome: "PAID" as const,
      evidence,
      explanation: EXPLAIN,
      stripePaymentId: `pi_two${householdId}`,
    });
    const resolution = (id: string) => prisma.ptaVolunteerPaymentResolution.findUniqueOrThrow({ where: { id } });
    const audits = (action: string, resourceId: string) => prisma.auditEvent.findMany({ where: { organizationId: orgId, action: `pta.volunteer_hours.${action}`, resourceId } });
    const propose = async (id: string, input: object = {}, who = actor) => {
      const result = await (await raw()).settlePayment(orgId, { ...paid(id), ...input }, who);
      expect(result).toMatchObject({ result: "AWAITING_APPROVAL" });
      return (result as { resolutionId: string }).resolutionId;
    };
    const decide = async (resolutionId: string, decision: "APPROVE" | "REJECT" | "CANCEL", who: { userId: string }, organizationId = orgId) =>
      (await raw()).decidePaymentResolution(organizationId, resolutionId, decision, null, who);
    const FORBIDDEN = { code: "PTA_SELF_APPROVAL_FORBIDDEN" };
    afterEach(async () => {
      await prisma.ptaVolunteerPaymentResolution.deleteMany({ where: { organizationId: orgId } });
    });

    it("keeps the answer for a second officer, changes nothing until then, and never shows it as Stripe's", async () => {
      const { id } = await stranded();
      const { listVolunteerPayments } = await raw();
      const resolutionId = await propose(id);
      expect((await purchases())[0].status).toBe("PENDING");
      expect(await minutes()).toBe(0);
      expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength(0);
      expect(await audits("payment_resolution_requested", resolutionId)).toHaveLength(1);
      const asChecker = await listVolunteerPayments(orgId, periodId, Date.now(), checker.userId);
      expect(asChecker.history.find((h) => h.id === id)?.display).toBe("AWAITING_APPROVAL");
      expect(asChecker.toSettle.find((p) => p.id === id)).toMatchObject({ awaitingApproval: true });
      expect(asChecker.awaitingApproval.find((r) => r.id === resolutionId)).toMatchObject({ byViewer: false, viewerMayDecide: true, escalation: null, explanation: EXPLAIN });
      const asMaker = await listVolunteerPayments(orgId, periodId, Date.now(), actor.userId);
      expect(asMaker.awaitingApproval.find((r) => r.id === resolutionId)).toMatchObject({ byViewer: true, viewerMayDecide: false });

      expect(await decide(resolutionId, "APPROVE", checker)).toMatchObject({ settledBy: "officer", result: "PAID" });
      expect(await minutes()).toBe(1200);
      expect(await resolution(resolutionId)).toMatchObject({ status: "APPROVED", decidedByUserId: checker.userId, initiatedByUserId: actor.userId });
      expect(await audits("payment_resolution_approved", resolutionId)).toHaveLength(1);
      const [settled] = await audits("payment_settled", id);
      expect(settled.after).toMatchObject({ settledBy: "officer", resolutionId, initiatedByUserId: actor.userId, approvedByUserId: checker.userId });
      const row = (await listVolunteerPayments(orgId, periodId)).history.find((h) => h.id === id);
      expect(row).toMatchObject({ display: "MANUALLY_VERIFIED", confirmation: "MANUALLY_VERIFIED" });
      await expect(decide(resolutionId, "APPROVE", checker)).rejects.toMatchObject(BUSY);
      expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength(1);
    });

    it("a payment settled by one officer before two-officer approval never shows as two officers", async () => {
      const { id } = await stranded();
      // As settled before this change: the payment credited, with one officer's audit row and no approval.
      await prisma.ptaVolunteerBuyoutPurchase.update({ where: { id }, data: { status: "COMPLETED", providerPaymentIntentId: `pi_old${householdId}`, completedAt: new Date() } });
      await prisma.auditEvent.create({
        data: { organizationId: orgId, actorId: actor.userId, action: "pta.volunteer_hours.payment_settled", resource: "pta_volunteer_buyout_purchase", resourceId: id, after: { settledBy: "officer", result: "PAID", stripePaymentId: `pi_old${householdId}` } },
      });
      const row = async () => (await (await raw()).listVolunteerPayments(orgId, periodId)).history.find((h) => h.id === id);
      expect(await row()).toMatchObject({ display: "MANUALLY_VERIFIED_ONE_OFFICER", confirmation: "MANUALLY_VERIFIED_ONE_OFFICER" });
      // Naming an approval that never happened doesn't make it two officers either.
      await prisma.auditEvent.updateMany({ where: { organizationId: orgId, resourceId: id }, data: { after: { settledBy: "officer", result: "PAID", resolutionId: "made-up" } } });
      expect((await row())?.display).toBe("MANUALLY_VERIFIED_ONE_OFFICER");
    });

    it("a family member stays refused as approver, even as the only other officer, and the answer waits", async () => {
      const { id } = await stranded();
      const parent = await officer();
      await prisma.ptaHouseholdAdult.create({ data: { organizationId: orgId, householdId, userId: parent.userId, name: "Officer Parent" } });
      await prisma.organizationMembership.updateMany({ where: { organizationId: orgId, userId: { notIn: [actor.userId, parent.userId] } }, data: { status: "suspended" } });
      try {
        const result = await (await raw()).settlePayment(orgId, paid(id), actor);
        expect(result).toMatchObject({ result: "AWAITING_APPROVAL", escalation: expect.stringMatching(/isn't in this family/) });
        const resolutionId = (result as { resolutionId: string }).resolutionId;
        await expect(decide(resolutionId, "APPROVE", parent)).rejects.toMatchObject(FORBIDDEN);
        expect(await resolution(resolutionId)).toMatchObject({ status: "PENDING" });
        expect(await minutes()).toBe(0);
      } finally {
        await prisma.organizationMembership.updateMany({ where: { organizationId: orgId }, data: { status: "active" } });
      }
    });

    it("refuses an approval by the officer who answered, whatever role they hold", async () => {
      const { id } = await stranded();
      const resolutionId = await propose(id);
      await expect(decide(resolutionId, "APPROVE", actor)).rejects.toMatchObject(FORBIDDEN);
      await expect(decide(resolutionId, "REJECT", actor)).rejects.toMatchObject(FORBIDDEN);
      await prisma.organizationMembership.updateMany({ where: { organizationId: orgId, userId: actor.userId }, data: { role: "ORG_OWNER" } });
      try {
        await expect(decide(resolutionId, "APPROVE", actor)).rejects.toMatchObject(FORBIDDEN);
      } finally {
        await prisma.organizationMembership.updateMany({ where: { organizationId: orgId, userId: actor.userId }, data: { role: "FINANCE" } });
      }
      expect(await resolution(resolutionId)).toMatchObject({ status: "PENDING" });
      expect(await minutes()).toBe(0);
    });

    it("five officers approving at once make one change", async () => {
      const { id } = await stranded();
      const resolutionId = await propose(id);
      const officers = await Promise.all(Array.from({ length: 5 }, () => officer()));
      const results = await Promise.allSettled(officers.map((o) => decide(resolutionId, "APPROVE", o)));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      for (const r of results.filter((r): r is PromiseRejectedResult => r.status === "rejected")) expect(r.reason).toMatchObject(BUSY);
      expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength(1);
      expect(await minutes()).toBe(1200);
      expect(await audits("payment_resolution_approved", resolutionId)).toHaveLength(1);
      expect(await audits("payment_settled", id)).toHaveLength(1);
      expect((await resolution(resolutionId)).status).toBe("APPROVED");
    });

    it("refuses officers without the payments permission, suspended, outside the organization, or in the family", async () => {
      const { id } = await stranded();
      const resolutionId = await propose(id);
      await expect(decide(resolutionId, "APPROVE", await officer("STAFF"))).rejects.toMatchObject(FORBIDDEN);
      await expect(decide(resolutionId, "APPROVE", await officer("READ_ONLY"))).rejects.toMatchObject(FORBIDDEN);
      await expect(decide(resolutionId, "APPROVE", await officer("FINANCE", orgId, "suspended"))).rejects.toMatchObject(FORBIDDEN);
      const stranger = await prisma.user.create({ data: { email: `stranger-${Math.random()}@example.test`, passwordHash: "not-real" } });
      await expect(decide(resolutionId, "APPROVE", { userId: stranger.id })).rejects.toMatchObject(FORBIDDEN);
      const parent = await officer();
      await prisma.ptaHouseholdAdult.create({ data: { organizationId: orgId, householdId, userId: parent.userId, name: "Officer Parent" } });
      await expect(decide(resolutionId, "APPROVE", parent)).rejects.toMatchObject(FORBIDDEN);

      // Another organization's officer, through either organization.
      const otherOrg = await prisma.organization.create({ data: { slug: `pta-two-${Date.now()}`, name: "Second Opinion PTA", primaryVertical: "PTA" } });
      const outsider = await officer("ORG_OWNER", otherOrg.id);
      await expect(decide(resolutionId, "APPROVE", outsider, otherOrg.id)).rejects.toThrow(/isn't waiting for approval in this organization/);
      await expect(decide(resolutionId, "APPROVE", outsider)).rejects.toMatchObject(FORBIDDEN);
      await expect((await raw()).settlePayment(otherOrg.id, paid(id), outsider)).rejects.toThrow(/no unsettled online payment/);
      await expect((await raw()).listVolunteerPayments(otherOrg.id, periodId)).resolves.toMatchObject({ awaitingApproval: [] });

      expect(await resolution(resolutionId)).toMatchObject({ status: "PENDING", decidedByUserId: null });
      expect(await minutes()).toBe(0);
    });

    it("a rejection or a cancellation changes nothing, and a new answer can then be given", async () => {
      const { id } = await stranded();
      const first = await propose(id);
      await expect(propose(id, { outcome: "NOT_PAID", stripePaymentId: null })).rejects.toMatchObject(BUSY);
      await expect(decide(first, "CANCEL", checker)).rejects.toMatchObject(FORBIDDEN);
      expect(await decide(first, "REJECT", checker)).toEqual({ status: "REJECTED" });
      await expect(decide(first, "APPROVE", await officer())).rejects.toMatchObject(BUSY);
      expect(await audits("payment_resolution_rejected", first)).toHaveLength(1);
      expect((await purchases())[0].status).toBe("PENDING");

      const second = await propose(id, { outcome: "NOT_PAID", stripePaymentId: null });
      expect(await decide(second, "CANCEL", actor)).toEqual({ status: "CANCELLED" });
      expect(await audits("payment_resolution_cancelled", second)).toHaveLength(1);
      expect((await purchases())[0].status).toBe("PENDING");
      expect(await minutes()).toBe(0);
    });

    it("with no second eligible officer, the answer waits and says how to get one", async () => {
      const { id } = await stranded();
      await prisma.organizationMembership.updateMany({ where: { organizationId: orgId, userId: { not: actor.userId } }, data: { status: "suspended" } });
      try {
        const result = await (await raw()).settlePayment(orgId, paid(id), actor);
        expect(result).toMatchObject({ result: "AWAITING_APPROVAL", escalation: expect.stringMatching(/second treasurer or finance officer, or contact Unestra support/) });
        const listed = (await (await raw()).listVolunteerPayments(orgId, periodId, Date.now(), actor.userId)).awaitingApproval;
        expect(listed.find((r) => r.targetId === id)?.escalation).toMatch(/Until then nothing is changed/);
        await expect(decide((result as { resolutionId: string }).resolutionId, "APPROVE", actor)).rejects.toMatchObject(FORBIDDEN);
        expect(await minutes()).toBe(0);
      } finally {
        await prisma.organizationMembership.updateMany({ where: { organizationId: orgId }, data: { status: "active" } });
      }
    });

    it("needs an explanation, and refuses while a bank payment may still arrive", async () => {
      const { id } = await stranded();
      await expect((await raw()).settlePayment(orgId, { ...paid(id), explanation: "" }, actor)).rejects.toThrow(/Explain why it is right/);
      await prisma.pendingPayment.updateMany({ where: { organizationId: orgId }, data: { status: "PROCESSING" } });
      await expect(propose(id)).rejects.toMatchObject({ ...BUSY, message: expect.stringMatching(/bank payment for this is still processing/) });
      expect((await (await raw()).listVolunteerPayments(orgId, periodId)).toSettle.find((p) => p.id === id)?.bankProcessingUntil).toBeTruthy();
      expect(await prisma.ptaVolunteerPaymentResolution.count({ where: { targetId: id } })).toBe(0);

      // An answer given before the bank payment showed up can't be approved while it is processing.
      await prisma.pendingPayment.updateMany({ where: { organizationId: orgId }, data: { status: "PENDING" } });
      const resolutionId = await propose(id);
      await prisma.pendingPayment.updateMany({ where: { organizationId: orgId }, data: { status: "PROCESSING" } });
      await expect(decide(resolutionId, "APPROVE", checker)).rejects.toMatchObject(BUSY);
      expect(await minutes()).toBe(0);
      expect((await resolution(resolutionId)).status).toBe("PENDING");
    });

    it("if Stripe can answer by the time of approval, Stripe's answer counts", async () => {
      const { id } = await stranded();
      const resolutionId = await propose(id);
      stripe.fail.accountLost = false;
      expect(await decide(resolutionId, "APPROVE", checker)).toMatchObject({ settledBy: "stripe", result: "NOT_PAID" });
      expect((await purchases())[0].status).toBe("FAILED");
      expect(await resolution(resolutionId)).toMatchObject({ status: "SUPERSEDED" });
      expect(await minutes()).toBe(0);
    });

    it("a leftover-hour charge needs a second officer as well", async () => {
      const { id } = await newCharge();
      const page = stripe.pay((await startCharge(id)).url);
      await prisma.pendingPayment.updateMany({ where: { stripeSessionId: page.id }, data: { createdAt: back(3) } });
      stripe.fail.accountLost = true;
      const resolutionId = await propose(id, { kind: "charge" });
      expect((await charge(id)).status).not.toBe("PAID");
      await decide(resolutionId, "APPROVE", checker);
      expect((await charge(id)).status).toBe("PAID");
      const listed = (await (await raw()).listVolunteerPayments(orgId, periodId)).charges.find((c) => c.id === id);
      expect(listed).toMatchObject({ display: "MANUALLY_VERIFIED" });
      const line = await prisma.ptaVolunteerLedgerEntry.findFirstOrThrow({ where: { sourceType: "assessmentChargePayment", sourceId: id } });
      expect(line.description).toBe("Volunteer hour assessment payment (Stripe, manually verified by two officers, not confirmed by Stripe)");
      const { buildFinancialReportData } = await import("../reports/financial");
      const report = await buildFinancialReportData(orgId, { requirementPeriodId: periodId, householdId }, "Test");
      expect(report.rows.find((r) => r.transactionId === id)?.paymentMethod).toBe("STRIPE (manually verified by two officers, not confirmed by Stripe)");
    });

    it("so do refunds Stripe can't confirm", async () => {
      await recordPurchase(stripe.pay((await start()).url));
      const [{ id }] = await purchases();
      await stoppedHalfway(id);
      stripe.fail.accountLost = true;
      const { settleRefund } = await raw();
      const result = await settleRefund(orgId, { purchaseId: id, outcome: "NOT_SENT", evidence, explanation: EXPLAIN }, actor);
      expect(result).toMatchObject({ result: "AWAITING_APPROVAL" });
      expect((await purchases())[0]).toMatchObject({ refundedAmountCents: 12_500 });
      await expect(decide((result as { resolutionId: string }).resolutionId, "APPROVE", actor)).rejects.toMatchObject(FORBIDDEN);
      expect(await decide((result as { resolutionId: string }).resolutionId, "APPROVE", checker)).toMatchObject({ settledBy: "officer", outcome: "NOT_SENT" });
      expect((await purchases())[0]).toMatchObject({ refundedAmountCents: 0, refundedMinutes: 0 });
    });
    it("two officers only when the approving officer is on record, and the family panel shows the same", async () => {
      const { id } = await stranded();
      const resolutionId = await propose(id);
      await decide(resolutionId, "APPROVE", checker);
      const tag = `Two${Date.now()}`;
      await prisma.ptaHousehold.update({ where: { id: householdId }, data: { displayName: `Lee ${tag}` } });
      const panel = async () =>
        (await (await import("../household-payments")).searchPaymentHouseholds(orgId, periodId, tag, { canRecordOffline: true, canSettle: true })).results[0].history.find((h) => h.id === id);
      expect(await panel()).toMatchObject({ display: "MANUALLY_VERIFIED" });
      // The same approval, but the audit doesn't name who approved it: one officer.
      const [settled] = await audits("payment_settled", id);
      const rest = { ...(settled.after as Record<string, unknown>) };
      delete rest.approvedByUserId;
      await prisma.auditEvent.update({ where: { id: settled.id }, data: { after: rest as object } });
      expect((await (await raw()).listVolunteerPayments(orgId, periodId)).history.find((h) => h.id === id)?.display).toBe("MANUALLY_VERIFIED_ONE_OFFICER");
      expect(await panel()).toMatchObject({ display: "MANUALLY_VERIFIED_ONE_OFFICER" });
    });

    it("the financial report and the ledger never show an officer-verified payment as plain Stripe", async () => {
      const report = async () => {
        const { buildFinancialReportData, FINANCIAL_COLUMNS } = await import("../reports/financial");
        const data = await buildFinancialReportData(orgId, { requirementPeriodId: periodId, householdId }, "Test");
        const column = FINANCIAL_COLUMNS.find((c) => c.header === "Payment method")!;
        return (id: string) => column.getValue(data.rows.find((r) => r.transactionId === id)!);
      };
      // Stripe's own confirmation stays plain.
      await recordPurchase(stripe.pay((await start()).url));
      const [byStripe] = await purchases();
      expect((await report())(byStripe.id)).toBe("STRIPE");
      expect((await ledger("PAYMENT_ELECTRONIC"))[0].description).toBe("Volunteer hour buyout payment (Stripe)");
      await prisma.ptaVolunteerLedgerEntry.deleteMany({ where: { householdId } });
      await prisma.ptaVolunteerBuyoutPurchase.deleteMany({ where: { householdId } });

      // Settled by two officers.
      const { id } = await stranded();
      await decide(await propose(id), "APPROVE", checker);
      expect((await report())(id)).toBe("STRIPE (manually verified by two officers, not confirmed by Stripe)");
      expect((await ledger("PAYMENT_ELECTRONIC"))[0].description).toMatch(/\(Stripe, manually verified by two officers, not confirmed by Stripe\)$/);

      // Settled by one officer before two-officer approval.
      await prisma.auditEvent.updateMany({ where: { organizationId: orgId, resourceId: id, action: "pta.volunteer_hours.payment_settled" }, data: { after: { settledBy: "officer", result: "PAID" } } });
      expect((await report())(id)).toBe("STRIPE (manually verified by one officer, before two-officer approval, not confirmed by Stripe)");
    });

    it("keeps the approver's notes with the approval", async () => {
      const { id } = await stranded();
      const resolutionId = await propose(id);
      await (await raw()).decidePaymentResolution(orgId, resolutionId, "APPROVE", "  Matched the bank statement  ", checker);
      expect(await resolution(resolutionId)).toMatchObject({ status: "APPROVED", decisionNotes: "Matched the bank statement" });
      const [approved] = await audits("payment_resolution_approved", resolutionId);
      expect(approved.after).toMatchObject({ notes: "Matched the bank statement" });
    });

    it("an approval and Stripe's message for the same payment make one change", async () => {
      const { id, url } = await stranded();
      const resolutionId = await propose(id);
      const page = stripe.pay(url);
      const results = await Promise.allSettled([decide(resolutionId, "APPROVE", checker), recordPurchase(page)]);
      for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject(BUSY);
      expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength(1);
      expect(await minutes()).toBe(1200);
      expect((await resolution(resolutionId)).status).toMatch(/^(APPROVED|SUPERSEDED)$/);
    });

    it("Stripe's message closes an answer still waiting, so it neither blocks nor counts twice", async () => {
      const { id, url } = await stranded();
      const resolutionId = await propose(id);
      await recordPurchase(stripe.pay(url));
      expect(await resolution(resolutionId)).toMatchObject({ status: "SUPERSEDED" });
      expect(await audits("payment_resolution_superseded", resolutionId)).toHaveLength(1);
      await expect(decide(resolutionId, "APPROVE", checker)).rejects.toMatchObject(BUSY);
      expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength(1);
    });

    it("an approval that finds the item settled another way closes the answer", async () => {
      const { id } = await stranded();
      const resolutionId = await propose(id, { outcome: "NOT_PAID", stripePaymentId: null });
      // Settled behind the answer's back, as an older version or a manual fix would.
      await prisma.ptaVolunteerBuyoutPurchase.update({ where: { id }, data: { status: "FAILED" } });
      await expect(decide(resolutionId, "APPROVE", checker)).rejects.toMatchObject(BUSY);
      expect(await resolution(resolutionId)).toMatchObject({ status: "SUPERSEDED" });
      expect(await minutes()).toBe(0);
    });

    it("refuses a refund approval when the amount changed since the answer, and closes the answer", async () => {
      await recordPurchase(stripe.pay((await start()).url));
      const [{ id }] = await purchases();
      await stoppedHalfway(id);
      stripe.fail.accountLost = true;
      const proposed = await (await raw()).settleRefund(orgId, { purchaseId: id, outcome: "NOT_SENT", evidence, explanation: EXPLAIN }, actor);
      const resolutionId = (proposed as { resolutionId: string }).resolutionId;
      expect((await resolution(resolutionId)).details).toMatchObject({ refundAmountCents: 12_500, refundMinutes: 600 });
      // The unfinished refund is now a different one from the one the approver is shown.
      await prisma.ptaVolunteerBuyoutPurchase.update({ where: { id }, data: { refundedAmountCents: 20_000, refundedMinutes: 960 } });
      await prisma.$executeRaw`UPDATE "PtaVolunteerBuyoutPurchase" SET "updatedAt" = now() - interval '1 hour' WHERE id = ${id}`;
      await expect(decide(resolutionId, "APPROVE", checker)).rejects.toMatchObject({ code: "PTA_VALIDATION_ERROR", message: expect.stringMatching(/changed since the answer was given/) });
      expect((await purchases())[0]).toMatchObject({ refundedAmountCents: 20_000, refundedMinutes: 960 });
      expect(await resolution(resolutionId)).toMatchObject({ status: "SUPERSEDED" });
    });

    it("refuses an answer whose amount doesn't match the payment, without calling it money Stripe received", async () => {
      const { id } = await stranded();
      const resolutionId = await propose(id);
      await prisma.pendingPayment.updateMany({ where: { organizationId: orgId, stripeSessionId: { in: [...stripe.pages.keys()] } }, data: { totalCents: 9_900 } });
      await expect(decide(resolutionId, "APPROVE", checker)).rejects.toMatchObject({ code: "PTA_VALIDATION_ERROR", message: expect.stringMatching(/doesn't match the payment/) });
      expect(await prisma.ptaVolunteerReviewFlag.count({ where: { organizationId: orgId, householdId, description: { contains: "Stripe received" } } })).toBe(0);
      expect((await purchases())[0].status).toBe("PENDING");
      expect(await minutes()).toBe(0);
      expect(await resolution(resolutionId)).toMatchObject({ status: "SUPERSEDED" });
    });

    it("the daily check and an offline record close answers still waiting", async () => {
      const waiting = (targetKind: "purchase" | "charge", targetId: string) =>
        prisma.ptaVolunteerPaymentResolution.create({
          data: { organizationId: orgId, requirementPeriodId: periodId, householdId, action: "PAYMENT", targetKind, targetId, outcome: "NOT_PAID", details: {}, evidence, explanation: EXPLAIN, initiatedByUserId: actor.userId },
        });
      const { url } = await start();
      const [{ id }] = await purchases();
      const forPurchase = await waiting("purchase", id);
      [...stripe.pages.values()].find((p) => p.url === url)!.status = "expired";
      await (await import("../payment-check")).checkVolunteerPayments(Date.now() + 3 * 60 * 60_000);
      expect((await purchases())[0].status).toBe("FAILED");
      expect(await resolution(forPurchase.id)).toMatchObject({ status: "SUPERSEDED" });

      const { id: chargeId } = await newCharge();
      await startCharge(chargeId);
      const forCharge = await waiting("charge", chargeId);
      await (await import("../assessment-payments")).recordOfflineVolunteerAssessmentPayment(orgId, chargeId, { paymentMethod: "CHECK" }, actor);
      expect(await resolution(forCharge.id)).toMatchObject({ status: "SUPERSEDED" });
    });

    it("an approver who loses the role while approving changes nothing", async () => {
      const { id } = await stranded();
      const resolutionId = await propose(id);
      const demoted = await officer();
      // The role is taken away after the first check, while Stripe is being asked.
      stripe.api.checkout.sessions.retrieve.mockImplementationOnce(async () => {
        await prisma.organizationMembership.updateMany({ where: { organizationId: orgId, userId: demoted.userId }, data: { role: "STAFF" } });
        throw Object.assign(new Error("account no longer connected"), { type: "StripePermissionError", code: "account_invalid", statusCode: 403 });
      });
      await expect(decide(resolutionId, "APPROVE", demoted)).rejects.toMatchObject(FORBIDDEN);
      expect(await resolution(resolutionId)).toMatchObject({ status: "PENDING", decidedByUserId: null });
      expect((await purchases())[0].status).toBe("PENDING");
      expect(await minutes()).toBe(0);
      expect(await decide(resolutionId, "APPROVE", checker)).toMatchObject({ result: "PAID" });
    });
  });

  describe("after the organization turns buyouts off", () => {
    const evidence = "Looked in the school's own Stripe dashboard";
    const family = async () => {
      householdId = (await prisma.ptaHousehold.create({ data: { organizationId: orgId, displayName: `Off ${Math.random()}`, status: "ACTIVE", schoolYear: "2026-2027" } })).id;
      return householdId;
    };
    const stale = async (sessionId: string, purchaseId: string) => {
      const createdAt = new Date(Date.now() - 3 * 60 * 60_000);
      await prisma.ptaVolunteerBuyoutPurchase.updateMany({ where: { id: purchaseId }, data: { createdAt } });
      await prisma.pendingPayment.updateMany({ where: { stripeSessionId: sessionId }, data: { createdAt } });
    };
    const statusOf = async (id: string) => (await prisma.ptaVolunteerBuyoutPurchase.findUniqueOrThrow({ where: { id } })).status;
    const minutesOf = async (h: string) => (await (await import("../ledger")).getHouseholdLedgerTotals(orgId, periodId, h)).purchasedMinutes;
    beforeAll(async () => {
      await prisma.ptaProfile.upsert({
        where: { organizationId: orgId },
        create: { organizationId: orgId, schoolOrPtaName: "Safety PTA", currentSchoolYear: "2026-2027", ptaVolunteerRequirementsEnabled: true, ptaVolunteerBuyoutEnabled: true },
        update: { ptaVolunteerRequirementsEnabled: true, ptaVolunteerBuyoutEnabled: true },
      });
    });
    afterAll(async () => {
      await prisma.ptaProfile.deleteMany({ where: { organizationId: orgId } });
      await prisma.organizationStripeAccount.updateMany({ where: { stripeAccountId: ACCOUNT }, data: { detailsSubmitted: false } });
    });

    it("takes no new buyout, but finishes, reconciles, refunds and settles what was already started", async () => {
      const { requireVolunteerHoursFlag, checkVolunteerHoursAvailable, checkVolunteerPaymentsVisible } = await import("../guard");
      // Started while buyouts were on.
      const started: Record<string, { household: string; page: Page; id: string }> = {};
      for (const name of ["webhook", "dailyPaid", "dailyUnpaid", "bankReturned", "refund", "missed", "lost"]) {
        const household = await family();
        const { url } = await start();
        const page = [...stripe.pages.values()].find((p) => p.url === url)!;
        started[name] = { household, page, id: page.metadata.buyoutPurchaseId };
      }
      await recordPurchase(stripe.pay(started.refund.page.url));

      await prisma.ptaProfile.update({ where: { organizationId: orgId }, data: { ptaVolunteerBuyoutEnabled: false } });

      // No new checkout, purchase, election or quote: every such route asks this first.
      await expect(requireVolunteerHoursFlag(orgId, "buyout")).rejects.toMatchObject({ code: "PTA_VOLUNTEER_BUYOUT_DISABLED" });
      expect(await checkVolunteerHoursAvailable(orgId, "buyout")).toBe(false);
      // The officers' payments page and its settling routes stay open.
      expect(await checkVolunteerPaymentsVisible(orgId)).toBe(true);

      // A payment made before the switch is still recorded when Stripe's message comes.
      expect((await deliver(stripe.pay(started.webhook.page.url))).status).toBe(200);
      expect(await statusOf(started.webhook.id)).toBe("COMPLETED");

      // A returned bank payment is still processed.
      const bank = started.bankReturned.page;
      bank.status = "complete";
      await deliver(bank, `evt_bank_${bank.id}`, "checkout.session.async_payment_failed");
      expect((await prisma.pendingPayment.findFirstOrThrow({ where: { stripeSessionId: bank.id } })).status).toBe("FAILED");
      expect(await minutesOf(started.bankReturned.household)).toBe(0);

      // The daily check still credits a paid page and closes an expired one.
      stripe.pay(started.dailyPaid.page.url);
      await stale(started.dailyPaid.page.id, started.dailyPaid.id);
      await stale(started.dailyUnpaid.page.id, started.dailyUnpaid.id);
      started.dailyUnpaid.page.status = "expired";
      await (await import("../payment-check")).checkVolunteerPayments(Date.now() + 3 * 60 * 60_000);
      expect(await statusOf(started.dailyPaid.id)).toBe("COMPLETED");
      expect(await minutesOf(started.dailyPaid.household)).toBe(1200);
      expect(await statusOf(started.dailyUnpaid.id)).toBe("FAILED");

      // A refund of a payment already taken still goes through.
      const { refundPurchasedHours } = await import("../corrections");
      await refundPurchasedHours(orgId, started.refund.id, { refundMinutes: 600, refundAmountCents: 12_500, refundedSoFarCents: 0, reason: "Moved away mid-year" }, checker);
      expect(await minutesOf(started.refund.household)).toBe(600);

      // A Stripe message that never arrived is still found and recorded.
      const missed = stripe.pay(started.missed.page.url);
      await prisma.organizationStripeAccount.updateMany({ where: { stripeAccountId: ACCOUNT }, data: { detailsSubmitted: true } });
      const event = { id: `evt_missed_${missed.id}`, type: "checkout.session.completed", account: ACCOUNT, created: Math.floor(Date.now() / 1000) - 3600, data: { object: missed } };
      const client = { events: { list: (_: unknown, options: { stripeAccount: string }) => (async function* () { if (options.stripeAccount === ACCOUNT) yield event; })() } };
      const { recoverMissedConnectEvents } = await import("@/lib/stripe-webhooks/recovery");
      await recoverMissedConnectEvents(3, async () => client as never);
      expect(await statusOf(started.missed.id)).toBe("COMPLETED");

      // A payment Stripe can't confirm is still settled, by two officers.
      await stale(started.lost.page.id, started.lost.id);
      stripe.fail.accountLost = true;
      const recovery = withTwoOfficers(await import("../payment-recovery"));
      await recovery.settlePayment(orgId, { kind: "purchase", id: started.lost.id, outcome: "NOT_PAID", evidence }, actor);
      expect(await statusOf(started.lost.id)).toBe("FAILED");
      stripe.fail.accountLost = false;

      // And still nothing new: no family has a second purchase.
      for (const { household } of Object.values(started)) {
        expect(await prisma.ptaVolunteerBuyoutPurchase.count({ where: { householdId: household } })).toBe(1);
      }
    });

    it("makes no new leftover-hour charge or payment page, but settles the charges already made", async () => {
      const { requireNewVolunteerChargesAllowed } = await import("../guard");
      await prisma.ptaProfile.update({ where: { organizationId: orgId }, data: { ptaVolunteerBuyoutEnabled: true, ptaVolunteerAssessmentsEnabled: true } });
      await expect(requireNewVolunteerChargesAllowed(orgId)).resolves.toBeUndefined();
      const made: Record<string, { household: string; chargeId: string; page: Page }> = {};
      for (const name of ["webhook", "daily", "missed", "lost"]) {
        const household = await family();
        const { id } = await newCharge();
        const { url } = await startCharge(id);
        const page = [...stripe.pages.values()].find((p) => p.url === url)!;
        made[name] = { household, chargeId: id, page };
      }
      const offline = { household: await family(), chargeId: (await newCharge()).id };

      await prisma.ptaProfile.update({ where: { organizationId: orgId }, data: { ptaVolunteerBuyoutEnabled: false } });
      await expect(requireNewVolunteerChargesAllowed(orgId)).rejects.toMatchObject({ code: "PTA_VOLUNTEER_BUYOUT_DISABLED" });

      expect((await deliver(stripe.pay(made.webhook.page.url))).status).toBe(200);
      expect((await charge(made.webhook.chargeId)).status).toBe("PAID");

      stripe.pay(made.daily.page.url);
      await prisma.pendingPayment.updateMany({ where: { stripeSessionId: made.daily.page.id }, data: { createdAt: new Date(Date.now() - 3 * 60 * 60_000) } });
      await (await import("../payment-check")).checkVolunteerPayments(Date.now() + 3 * 60 * 60_000);
      expect((await charge(made.daily.chargeId)).status).toBe("PAID");

      const missed = stripe.pay(made.missed.page.url);
      await prisma.organizationStripeAccount.updateMany({ where: { stripeAccountId: ACCOUNT }, data: { detailsSubmitted: true } });
      const event = { id: `evt_missed_${missed.id}`, type: "checkout.session.completed", account: ACCOUNT, created: Math.floor(Date.now() / 1000) - 3600, data: { object: missed } };
      const client = { events: { list: (_: unknown, options: { stripeAccount: string }) => (async function* () { if (options.stripeAccount === ACCOUNT) yield event; })() } };
      await (await import("@/lib/stripe-webhooks/recovery")).recoverMissedConnectEvents(3, async () => client as never);
      expect((await charge(made.missed.chargeId)).status).toBe("PAID");

      stripe.pay(made.lost.page.url);
      await prisma.pendingPayment.updateMany({ where: { stripeSessionId: made.lost.page.id }, data: { createdAt: new Date(Date.now() - 3 * 60 * 60_000) } });
      stripe.fail.accountLost = true;
      householdId = made.lost.household;
      const recovery = withTwoOfficers(await import("../payment-recovery"));
      await recovery.settlePayment(orgId, { kind: "charge", id: made.lost.chargeId, outcome: "PAID", evidence, stripePaymentId: `pi_off${made.lost.household}` }, actor);
      expect((await charge(made.lost.chargeId)).status).toBe("PAID");
      stripe.fail.accountLost = false;

      householdId = offline.household;
      await (await assess()).recordOfflineVolunteerAssessmentPayment(orgId, offline.chargeId, { paymentMethod: "CHECK", reference: "4410" }, checker);
      expect((await charge(offline.chargeId)).status).toBe("PAID");
    });

    it("the daily check still obeys the platform switch and the pilot list", async () => {
      const household = await family();
      const { url } = await start();
      const page = stripe.pay(url);
      await stale(page.id, page.metadata.buyoutPurchaseId);
      await prisma.ptaProfile.update({ where: { organizationId: orgId }, data: { ptaVolunteerBuyoutEnabled: false } });
      const { checkVolunteerPayments } = await import("../payment-check");
      switches.platform = false;
      try {
        expect(await checkVolunteerPayments(Date.now() + 3 * 60 * 60_000)).toMatchObject({ skipped: expect.any(String) });
      } finally {
        switches.platform = true;
      }
      switches.blocked.add(orgId);
      try {
        await checkVolunteerPayments(Date.now() + 3 * 60 * 60_000);
      } finally {
        switches.blocked.delete(orgId);
      }
      expect(await minutesOf(household)).toBe(0);
      const job = await prisma.scheduledJob.findUnique({ where: { key: "volunteer-payment-check" } });
      expect(job?.enabled ?? false).toBe(false);
    });
  });

  describe("finding a family on the payments page", () => {
    const search = async (query: string, organizationId = orgId, period = periodId) =>
      (await import("../household-payments")).searchPaymentHouseholds(organizationId, period, query, { canRecordOffline: true, canSettle: true });

    it("finds this organization's families by name, with hours, the buyout amount, payments and allowed actions", async () => {
      const tag = `Zz${Date.now()}`;
      const name = `Okafor ${tag}`;
      await prisma.ptaHousehold.update({ where: { id: householdId }, data: { displayName: name } });
      const otherOrg = await prisma.organization.create({ data: { slug: `pta-search-${Date.now()}`, name: "Search Other PTA", primaryVertical: "PTA" } });
      await prisma.ptaHousehold.create({ data: { organizationId: otherOrg.id, displayName: `Okafor ${tag} elsewhere`, status: "ACTIVE", schoolYear: "2026-2027" } });

      const { results } = await search(`okafor ${tag}`.toLowerCase());
      expect(results.map((r) => r.name)).toEqual([name]);
      expect(results[0]).toMatchObject({ id: householdId, requiredMinutes: 1200, completedMinutes: 0, remainingMinutes: 1200, buyoutCents: 30_000, fullBuyoutCents: 25_000, paymentStatus: "NOTHING_PAID_FOR_REMAINING_HOURS" });
      expect(results[0].actions).toEqual({ recordOffline: true, refund: false, settle: false });

      await recordPurchase(stripe.pay((await start()).url));
      const [after] = (await search(tag)).results;
      expect(after).toMatchObject({ remainingMinutes: 0, paymentStatus: "REQUIREMENT_MET" });
      expect(after.history).toMatchObject([{ kind: "purchase", status: "COMPLETED", cents: 25_000 }]);
      expect(after.actions).toEqual({ recordOffline: false, refund: true, settle: false });

      // Another organization can't see this family, or use this period.
      const outside = await (await import("../household-payments")).searchPaymentHouseholds(otherOrg.id, periodId, tag, { canRecordOffline: true, canSettle: true }).catch((e) => e);
      expect(outside).toMatchObject({ code: "PTA_VOLUNTEER_PERIOD_NOT_FOUND" });
      await expect(search("x")).rejects.toMatchObject({ code: "PTA_VALIDATION_ERROR" });
    });

    it("offers nothing to record or settle while a bank payment is still processing", async () => {
      const tag = `Bank${Date.now()}`;
      await prisma.ptaHousehold.update({ where: { id: householdId }, data: { displayName: `Nguyen ${tag}` } });
      await start();
      await prisma.pendingPayment.updateMany({ where: { organizationId: orgId, stripeSessionId: { in: [...stripe.pages.keys()] } }, data: { status: "PROCESSING" } });
      const [found] = (await search(tag)).results;
      expect(found).toMatchObject({ paymentStatus: "BANK_PROCESSING", actions: { recordOffline: false, settle: false } });
    });

    it("matches % and _ as themselves, not as any letters", async () => {
      const tag = `Pct${Date.now()}`;
      await prisma.ptaHousehold.createMany({
        data: [`${tag} Smith`, `${tag} 100% Volunteer`, `${tag} Under_score`].map((displayName) => ({ organizationId: orgId, displayName, status: "ACTIVE", schoolYear: "2026-2027" })),
      });
      // Without escaping, these two would match every family.
      expect((await search("%%")).results).toEqual([]);
      expect((await search("__")).results).toEqual([]);
      expect((await search("0% v")).results.map((r) => r.name)).toEqual([`${tag} 100% Volunteer`]);
      expect((await search("r_s")).results.map((r) => r.name)).toEqual([`${tag} Under_score`]);
    });

    it("shows at most ten families and says there are more", async () => {
      const tag = `Many${Date.now()}`;
      await prisma.ptaHousehold.createMany({ data: Array.from({ length: 12 }, (_, i) => ({ organizationId: orgId, displayName: `${tag} ${i}`, status: "ACTIVE", schoolYear: "2026-2027" })) });
      const found = await search(tag);
      expect(found.results).toHaveLength(10);
      expect(found.more).toBe(true);
    });
  });

  describe("acceptance: settling, the daily check and the officer list", () => {
    const recovery = () => import("../payment-recovery").then(withTwoOfficers);
    const daily = async (hoursLater = 3) => (await import("../payment-check")).checkVolunteerPayments(Date.now() + hoursLater * 60 * 60_000);
    const evidence = "Looked in the school's own Stripe dashboard";
    const pageOf = (url: string) => [...stripe.pages.values()].find((p) => p.url === url)!;
    const stale = async (hours = 3) => {
      const { url } = await start();
      const [{ id }] = await purchases();
      const createdAt = new Date(Date.now() - hours * 60 * 60_000);
      await prisma.ptaVolunteerBuyoutPurchase.updateMany({ where: { id }, data: { createdAt } });
      await prisma.pendingPayment.updateMany({ where: { organizationId: orgId, stripeSessionId: pageOf(url).id }, data: { createdAt } });
      return { id: id as string, url, page: pageOf(url) };
    };
    const ledgerCount = async () => ({
      purchase: (await ledger("PURCHASE")).length,
      paid: (await ledger("PAYMENT_ELECTRONIC")).length,
      refund: (await ledger("REFUND")).length,
    });
    const settledEvents = (id: string) => prisma.auditEvent.findMany({ where: { organizationId: orgId, action: "pta.volunteer_hours.payment_settled", resourceId: id } });

    /** A second organization with its own Stripe account, period and family. */
    const other = { orgId: "", periodId: "", householdId: "", account: "" };
    beforeAll(async () => {
      const org = await prisma.organization.create({ data: { slug: `pta-other-${Date.now()}`, name: "Other Test PTA", primaryVertical: "PTA" } });
      other.orgId = org.id;
      other.account = `acct_other_${Date.now()}`;
      accountOf.set(org.id, other.account);
      await prisma.organizationStripeAccount.create({ data: { organizationId: org.id, stripeAccountId: other.account, accountMode: "test" } });
      const day = 24 * 60 * 60_000;
      const period = await prisma.ptaVolunteerRequirementPeriod.create({
        data: { organizationId: org.id, name: "Other period", periodType: "SCHOOL_YEAR", startsOn: new Date(Date.now() - 30 * day), endsOn: new Date(Date.now() + 30 * day), timezone: "America/New_York", requiredMinutesDefault: 1200, status: "ACTIVE" },
      });
      other.periodId = period.id;
      await prisma.ptaVolunteerPricingWindow.create({
        data: { organizationId: org.id, periodId: period.id, name: "FULL", startAt: new Date(Date.now() - 30 * day), endAt: new Date(Date.now() + 30 * day), timezone: "America/New_York", rateType: "FULL_BUYOUT", amountCents: 30_000, active: true },
      });
      const household = await prisma.ptaHousehold.create({ data: { organizationId: org.id, displayName: "Other family", status: "ACTIVE", schoolYear: "2026-2027" } });
      other.householdId = household.id;
      await prisma.organizationMembership.create({ data: { organizationId: org.id, userId: checker.userId, role: "FINANCE" } });
    });
    afterEach(async () => {
      await prisma.ptaVolunteerBuyoutPurchase.deleteMany({ where: { organizationId: other.orgId } });
      await prisma.pendingPayment.deleteMany({ where: { organizationId: other.orgId } });
      await prisma.ptaVolunteerLedgerEntry.deleteMany({ where: { organizationId: other.orgId } });
      await prisma.ptaVolunteerReviewFlag.deleteMany({ where: { organizationId: other.orgId } });
    });
    const otherStale = async () => {
      const { url } = await (await lib()).createVolunteerBuyoutCheckout(other.orgId, other.periodId, other.householdId, FULL, actor);
      const purchase = await prisma.ptaVolunteerBuyoutPurchase.findFirstOrThrow({ where: { organizationId: other.orgId, status: "PENDING" } });
      const createdAt = new Date(Date.now() - 3 * 60 * 60_000);
      await prisma.ptaVolunteerBuyoutPurchase.update({ where: { id: purchase.id }, data: { createdAt } });
      await prisma.pendingPayment.updateMany({ where: { organizationId: other.orgId }, data: { createdAt } });
      return { id: purchase.id as string, page: pageOf(url) };
    };

    describe("settlement endpoints", () => {
      it("an officer can't turn an expired page into a paid one", async () => {
        const { id, page } = await stale();
        page.status = "expired";
        const { settlePayment } = await recovery();
        expect(await settlePayment(orgId, { kind: "purchase", id, outcome: "PAID", evidence, stripePaymentId: "pi_madeup12345" }, actor)).toEqual({ settledBy: "stripe", result: "NOT_PAID" });
        expect((await purchases())[0].status).toBe("FAILED");
        expect(await minutes()).toBe(0);
      });

      it("an officer can't turn a failed bank payment into a paid one", async () => {
        const { id, page } = await stale();
        Object.assign(page, { status: "complete", payment_status: "unpaid", payment_intent: { id: `pi_${page.id}`, status: "requires_payment_method" } });
        const { settlePayment } = await recovery();
        expect(await settlePayment(orgId, { kind: "purchase", id, outcome: "PAID", evidence, stripePaymentId: `pi_${page.id}` }, actor)).toMatchObject({ result: "NOT_PAID" });
        expect(await minutes()).toBe(0);
      });

      it("an officer can't settle a bank payment that is still processing, either way", async () => {
        const { id, page } = await stale();
        Object.assign(page, { status: "complete", payment_status: "unpaid", payment_intent: { id: `pi_${page.id}`, status: "processing" } });
        const { settlePayment } = await recovery();
        for (const outcome of ["PAID", "NOT_PAID"] as const) {
          await expect(settlePayment(orgId, { kind: "purchase", id, outcome, evidence, stripePaymentId: `pi_${page.id}` }, actor)).rejects.toMatchObject(BUSY);
        }
        expect((await purchases())[0].status).toBe("PENDING");
        expect(await settledEvents(id)).toHaveLength(0);
      });

      it("another organization's officer can't settle, refund or list this family's payments", async () => {
        const { id } = await stale();
        const { settlePayment, settleRefund, listVolunteerPayments } = await recovery();
        const { refundPurchasedHours } = await import("../corrections");
        stripe.fail.accountLost = true;
        await expect(settlePayment(other.orgId, { kind: "purchase", id, outcome: "NOT_PAID", evidence }, actor)).rejects.toThrow(/no unsettled/);
        stripe.fail.accountLost = false;
        await recordPurchase(stripe.pay(stripe.openPages()[0]?.url ?? (await start()).url)).catch(() => null);
        const paid = (await purchases()).find((p: { status: string }) => p.status === "COMPLETED");
        expect(paid).toBeTruthy();
        await expect(settleRefund(other.orgId, { purchaseId: paid.id, outcome: "SENT", evidence, stripeRefundId: "re_abcdefgh123" }, actor)).rejects.toThrow(/not found/);
        await expect(refundPurchasedHours(other.orgId, paid.id, { refundMinutes: 60, refundAmountCents: 100, refundedSoFarCents: 0, reason: "x" }, actor)).rejects.toThrow(/not found/);
        const theirs = await listVolunteerPayments(other.orgId, periodId, Date.now() + 3 * 60 * 60_000);
        expect(theirs.history).toHaveLength(0);
        expect(theirs.toSettle).toHaveLength(0);
        expect(stripe.refunds).toHaveLength(0);
        expect((await purchases()).map((p: { id: string }) => p.id)).toContain(id);
      });

      it("fifteen officer answers at once for a lost account credit the family once", async () => {
        const { id } = await stale();
        stripe.fail.accountLost = true;
        const { settlePayment } = await recovery();
        const same = `pi_found${householdId}`;
        const results = await Promise.allSettled([
          ...Array.from({ length: 10 }, () => settlePayment(orgId, { kind: "purchase", id, outcome: "PAID", evidence, stripePaymentId: same }, actor)),
          ...Array.from({ length: 5 }, (_, i) => settlePayment(orgId, { kind: "purchase", id, outcome: "PAID", evidence, stripePaymentId: `pi_other${i}${householdId}` }, actor)),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(await ledgerCount()).toEqual({ purchase: 1, paid: 1, refund: 0 });
        expect(await minutes()).toBe(1200);
        expect(await settledEvents(id)).toHaveLength(1);
      });

      it("doesn't report a paid page that couldn't be credited as paid, and keeps it on the review list", async () => {
        const { id, page } = await stale();
        stripe.fail.accountLost = true;
        await daily();
        stripe.fail.accountLost = false;
        stripe.pay(page.url);
        page.amount_total = 100;
        const { settlePayment } = await recovery();
        expect(await settlePayment(orgId, { kind: "purchase", id, outcome: "NOT_PAID", evidence }, actor)).toEqual({ settledBy: "stripe", result: "NEEDS_REVIEW" });
        expect(await minutes()).toBe(0);
        expect((await flags()).filter((f: { status: string }) => f.status === "OPEN").map((f: { sourceType: string }) => f.sourceType).sort()).toEqual(["buyoutPurchase", "paymentUnchecked"]);
        expect((await settledEvents(id))[0].after).toMatchObject({ result: "NEEDS_REVIEW" });
      });

      it("'paid' and 'not paid' for the same payment, in either order or at once, settle it one way only", async () => {
        const { settlePayment } = await recovery();
        const answers = (id: string, n: number) => ({
          PAID: () => settlePayment(orgId, { kind: "purchase", id, outcome: "PAID", evidence, stripePaymentId: `pi_both${n}${householdId}` }, actor),
          NOT_PAID: () => settlePayment(orgId, { kind: "purchase", id, outcome: "NOT_PAID", evidence }, actor),
        });
        stripe.fail.accountLost = true;
        for (let n = 0; n < 12; n++) {
          await prisma.ptaVolunteerBuyoutPurchase.deleteMany({ where: { householdId } });
          await prisma.ptaVolunteerLedgerEntry.deleteMany({ where: { householdId } });
          stripe.fail.accountLost = false;
          const { id } = await stale();
          stripe.fail.accountLost = true;
          const answer = answers(id, n);
          const order = n % 3 === 0 ? "together" : n % 3 === 1 ? "paid first" : "not paid first";
          const results =
            order === "together"
              ? await Promise.allSettled([answer.PAID(), answer.NOT_PAID()])
              : order === "paid first"
                ? [await Promise.allSettled([answer.PAID()]), await Promise.allSettled([answer.NOT_PAID()])].flat()
                : [await Promise.allSettled([answer.NOT_PAID()]), await Promise.allSettled([answer.PAID()])].flat();
          const won = results.filter((r) => r.status === "fulfilled");
          expect(won, order).toHaveLength(1);
          expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason, order).toMatchObject(BUSY);
          expect(await settledEvents(id), order).toHaveLength(1);
          const paid = (won[0] as PromiseFulfilledResult<{ result: string }>).value.result === "PAID";
          expect((await purchases())[0].status, order).toBe(paid ? "COMPLETED" : "FAILED");
          expect(await minutes(), order).toBe(paid ? 1200 : 0);
        }
      });

      it("'paid' and 'not paid' for the same leftover-hour charge, in either order or at once, settle it one way only", async () => {
        const { settlePayment } = await recovery();
        for (let n = 0; n < 9; n++) {
          householdId = (await prisma.ptaHousehold.create({ data: { organizationId: orgId, displayName: `Charge family ${n} ${Math.random()}`, status: "ACTIVE", schoolYear: "2026-2027" } })).id;
          const { id } = await newCharge();
          stripe.fail.accountLost = false;
          await startCharge(id);
          await prisma.pendingPayment.updateMany({ where: { organizationId: orgId, stripeSessionId: { in: [...stripe.pages.keys()] } }, data: { createdAt: new Date(Date.now() - 3 * 60 * 60_000) } });
          stripe.fail.accountLost = true;
          const answer = {
            PAID: () => settlePayment(orgId, { kind: "charge", id, outcome: "PAID", evidence, stripePaymentId: `pi_charge${n}${householdId}` }, actor),
            NOT_PAID: () => settlePayment(orgId, { kind: "charge", id, outcome: "NOT_PAID", evidence }, actor),
          };
          const order = ["together", "paid first", "not paid first"][n % 3];
          const results =
            order === "together"
              ? await Promise.allSettled([answer.PAID(), answer.NOT_PAID()])
              : order === "paid first"
                ? [...(await Promise.allSettled([answer.PAID()])), ...(await Promise.allSettled([answer.NOT_PAID()]))]
                : [...(await Promise.allSettled([answer.NOT_PAID()])), ...(await Promise.allSettled([answer.PAID()]))];
          expect(results.filter((r) => r.status === "fulfilled"), order).toHaveLength(1);
          expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason, order).toMatchObject(BUSY);
          const events = await prisma.auditEvent.findMany({ where: { organizationId: orgId, action: "pta.volunteer_hours.payment_settled", resourceId: id } });
          expect(events, order).toHaveLength(1);
          expect(await ledger("PAYMENT_ELECTRONIC"), order).toHaveLength((await charge(id)).status === "PAID" ? 1 : 0);
        }
      });

      it("'paid' and 'not paid' at once for a charge with no checkout record settle it one way only", async () => {
        const { settlePayment } = await recovery();
        const { id } = await newCharge();
        for (let n = 0; n < 8; n++) {
          await prisma.ptaVolunteerAssessmentCharge.update({
            where: { id },
            data: { status: "PENDING", amountPaidCents: 0, paidAt: null, paymentMethod: null, pendingPaymentId: null, providerPaymentIntentId: null, providerSessionId: `cs_legacy${n}${householdId}`, stripeConnectedAccountId: ACCOUNT, createdAt: new Date(Date.now() - 3 * 60 * 60_000) },
          });
          await prisma.ptaVolunteerLedgerEntry.deleteMany({ where: { householdId } });
          stripe.fail.accountLost = true;
          const results = await Promise.allSettled([
            settlePayment(orgId, { kind: "charge", id, outcome: "PAID", evidence, stripePaymentId: `pi_legacy${n}${householdId}` }, actor),
            settlePayment(orgId, { kind: "charge", id, outcome: "NOT_PAID", evidence }, actor),
          ]);
          expect(results.filter((r) => r.status === "fulfilled"), `round ${n}`).toHaveLength(1);
          expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength((await charge(id)).status === "PAID" ? 1 : 0);
        }
      });

      it("refuses a payment ID used by another organization exactly as it refuses an invalid one", async () => {
        const theirs = await otherStale();
        await prisma.ptaVolunteerBuyoutPurchase.update({ where: { id: theirs.id }, data: { status: "COMPLETED", providerPaymentIntentId: `pi_elsewhere${householdId}` } });
        const { id } = await stale();
        stripe.fail.accountLost = true;
        const { settlePayment } = await recovery();
        const paid = (stripePaymentId: string) => settlePayment(orgId, { kind: "purchase", id, outcome: "PAID", evidence, stripePaymentId }, actor);
        const invalidAnswer = await paid("not-an-id").catch((e) => e);
        const elsewhere = await paid(`pi_elsewhere${householdId}`).catch((e) => e);
        expect(elsewhere).toBeInstanceOf((await import("../../errors")).PtaError);
        expect({ code: elsewhere.code, message: elsewhere.message }).toEqual({ code: invalidAnswer.code, message: invalidAnswer.message });
        expect((await purchases())[0].status).toBe("PENDING");
        expect(await settledEvents(id)).toHaveLength(0);
      });

      it("ten settlements and the webhook at once credit a Stripe-paid page once", async () => {
        const { id, page } = await stale();
        stripe.pay(page.url);
        const { settlePayment } = await recovery();
        await Promise.allSettled([...Array.from({ length: 10 }, () => settlePayment(orgId, { kind: "purchase", id, outcome: "NOT_PAID", evidence }, actor)), deliver(page)]);
        expect(await ledgerCount()).toEqual({ purchase: 1, paid: 1, refund: 0 });
        expect(await minutes()).toBe(1200);
      });

      it("ten settlements of a charge at once credit it once", async () => {
        const { id } = await newCharge();
        const page = stripe.pay((await startCharge(id)).url);
        await prisma.pendingPayment.updateMany({ where: { stripeSessionId: page.id }, data: { createdAt: new Date(Date.now() - 3 * 60 * 60_000) } });
        const { settlePayment } = await recovery();
        await Promise.allSettled(Array.from({ length: 10 }, () => settlePayment(orgId, { kind: "charge", id, outcome: "PAID", evidence }, actor)));
        expect((await charge(id)).status).toBe("PAID");
        expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength(1);
      });

      it("a refund settled ten times at once is taken back once", async () => {
        await recordPurchase(stripe.pay((await start()).url));
        const [{ id, providerPaymentIntentId: pi }] = await purchases();
        const made = { id: `re_dash${householdId}`, payment_intent: pi, amount: 12_500, metadata: {}, status: "succeeded" };
        stripe.refunds.push(made);
        const { settleRefund } = await recovery();
        const input = { purchaseId: id, outcome: "SENT" as const, evidence, stripeRefundId: made.id, refundMinutes: 600, refundAmountCents: 12_500 };
        const results = await Promise.allSettled(Array.from({ length: 10 }, () => settleRefund(orgId, input, actor)));
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(await ledgerCount()).toMatchObject({ refund: 1 });
        expect(await minutes()).toBe(600);
        expect((await purchases())[0]).toMatchObject({ refundedAmountCents: 12_500, refundedMinutes: 600 });
        const events = await prisma.auditEvent.findMany({ where: { organizationId: orgId, action: "pta.volunteer_hours.refund_settled", resourceId: id } });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ actorId: actor.userId, after: expect.objectContaining({ evidence, stripeRefundId: made.id, cents: 12_500 }) });
      });

      it("leaves a refund that was started moments ago alone: it may still be on its way to Stripe", async () => {
        await recordPurchase(stripe.pay((await start()).url));
        const [{ id }] = await purchases();
        await prisma.ptaVolunteerBuyoutPurchase.update({ where: { id }, data: { refundedAmountCents: 12_500, refundedMinutes: 600 } });
        const { settleRefund, listVolunteerPayments } = await recovery();
        expect((await listVolunteerPayments(orgId, periodId)).unfinishedRefunds.filter((r) => r.purchaseId === id)).toHaveLength(0);
        await expect(settleRefund(orgId, { purchaseId: id, outcome: "NOT_SENT", evidence }, actor)).rejects.toMatchObject(BUSY);
        expect((await purchases())[0]).toMatchObject({ refundedAmountCents: 12_500, refundedMinutes: 600 });
        expect((await listVolunteerPayments(orgId, periodId, Date.now() + 15 * 60_000)).unfinishedRefunds.filter((r) => r.purchaseId === id)).toHaveLength(1);
      });

      it("a refund that failed in Stripe later can be recorded as failed, once, and refunded again", async () => {
        await recordPurchase(stripe.pay((await start()).url));
        const [{ id }] = await purchases();
        const { refundPurchasedHours } = await import("../corrections");
        await refundPurchasedHours(orgId, id, { refundMinutes: 1200, refundAmountCents: 25_000, refundedSoFarCents: 0, reason: "moved away" }, actor);
        const refund = stripe.refunds.at(-1)!;
        const { settleRefund, listVolunteerPayments } = await recovery();
        const failed = { purchaseId: id, outcome: "FAILED" as const, evidence, stripeRefundId: refund.id };
        await expect(settleRefund(orgId, failed, actor)).rejects.toThrow(/doesn't show this refund as failed/);
        refund.status = "failed";
        await daily();
        const failedHere = async () => (await listVolunteerPayments(orgId, periodId)).failedRefunds.filter((r) => r.purchaseId === id);
        expect(await failedHere()).toMatchObject([{ refundId: refund.id, cents: 25_000 }]);
        const row = async () => (await listVolunteerPayments(orgId, periodId)).history.find((h) => h.id === id);
        expect(await row()).toMatchObject({ refundedCents: 25_000, failedRefundCents: 25_000, unconfirmedRefundCents: 0, refundDoneCents: 0 });
        // Part of the same refund also counted as not finished: nothing is subtracted twice.
        await prisma.ptaVolunteerBuyoutPurchase.update({ where: { id }, data: { refundedAmountCents: 10_000 } });
        expect(await row()).toMatchObject({ refundedCents: 10_000, unconfirmedRefundCents: 0, failedRefundCents: 10_000, refundDoneCents: 0 });
        await prisma.ptaVolunteerBuyoutPurchase.update({ where: { id }, data: { refundedAmountCents: 25_000 } });
        const results = await Promise.allSettled(Array.from({ length: 5 }, () => settleRefund(orgId, failed, actor)));
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(await minutes()).toBe(1200);
        expect((await purchases())[0]).toMatchObject({ status: "COMPLETED", refundedAmountCents: 0, refundedMinutes: 0 });
        expect((await flags()).filter((f: { status: string; flagType: string }) => f.status === "OPEN" && f.flagType === "PAYMENT_NEEDS_REVIEW")).toEqual([]);
        expect(await failedHere()).toHaveLength(0);
        expect(await row()).toMatchObject({ refundedCents: 0, failedRefundCents: 0 });
        const totals = await (await import("../ledger")).getHouseholdLedgerTotals(orgId, periodId, householdId);
        expect(totals.refundedCents).toBe(0);
        await daily();
        expect(await minutes()).toBe(1200);
        await refundPurchasedHours(orgId, id, { refundMinutes: 1200, refundAmountCents: 25_000, refundedSoFarCents: 0, reason: "moved away" }, actor);
        expect(stripe.refunds.filter((r) => r.status === "succeeded")).toHaveLength(1);
        expect(await minutes()).toBe(0);
      });

      it("with the Stripe account gone, a refund can be recorded as failed only if Stripe reported it as failed", async () => {
        await recordPurchase(stripe.pay((await start()).url));
        const [{ id }] = await purchases();
        const { refundPurchasedHours } = await import("../corrections");
        await refundPurchasedHours(orgId, id, { refundMinutes: 1200, refundAmountCents: 25_000, refundedSoFarCents: 0, reason: "moved away" }, actor);
        const refund = stripe.refunds.at(-1)!;
        stripe.fail.accountLost = true;
        const { settleRefund } = await recovery();
        const failed = { purchaseId: id, outcome: "FAILED" as const, evidence, stripeRefundId: refund.id };
        await expect(settleRefund(orgId, failed, actor)).rejects.toThrow(/never reported it as failed/);
        expect(await minutes()).toBe(0);
        const { flagRefundFailed } = await import("../payment-review");
        await flagRefundFailed({ organizationId: orgId, refundId: refund.id, cents: 25_000 });
        expect(await settleRefund(orgId, failed, actor)).toMatchObject({ settledBy: "officer", outcome: "FAILED" });
        expect(await minutes()).toBe(1200);
      });

      it("a failed refund's review item can't be closed by hand, and a closed or another organization's item doesn't count", async () => {
        await recordPurchase(stripe.pay((await start()).url));
        const [{ id }] = await purchases();
        const { refundPurchasedHours, resolveReviewFlag } = await import("../corrections");
        await refundPurchasedHours(orgId, id, { refundMinutes: 1200, refundAmountCents: 25_000, refundedSoFarCents: 0, reason: "moved away" }, actor);
        const refund = stripe.refunds.at(-1)!;
        const { flagRefundFailed } = await import("../payment-review");
        await flagRefundFailed({ organizationId: orgId, refundId: refund.id, cents: 25_000 });
        const [flag] = (await flags()).filter((f: { sourceType: string }) => f.sourceType === "stripeRefundFailed");
        await expect(resolveReviewFlag(orgId, flag.id, "done", actor)).rejects.toThrow(/Payments to settle/);
        expect((await flags()).find((f: { id: string }) => f.id === flag.id).status).toBe("OPEN");

        await prisma.ptaVolunteerReviewFlag.update({ where: { id: flag.id }, data: { status: "RESOLVED" } });
        await prisma.ptaVolunteerReviewFlag.create({
          data: { organizationId: other.orgId, requirementPeriodId: other.periodId, householdId: other.householdId, flagType: "PAYMENT_NEEDS_REVIEW", description: "x", sourceType: "stripeRefundFailed", sourceId: refund.id },
        });
        stripe.fail.accountLost = true;
        const { settleRefund } = await recovery();
        await expect(settleRefund(orgId, { purchaseId: id, outcome: "FAILED", evidence, stripeRefundId: refund.id }, actor)).rejects.toThrow(/never reported it as failed/);
        expect(await minutes()).toBe(0);
      });

      it("a halfway refund settled with two different refund IDs at once is taken back once", async () => {
        await recordPurchase(stripe.pay((await start()).url));
        const [{ id, providerPaymentIntentId: pi }] = await purchases();
        await stoppedHalfway(id);
        const made = (n: number) => ({ id: `re_two${n}${householdId}`, payment_intent: pi, amount: 12_500, metadata: {}, status: "succeeded" });
        stripe.refunds.push(made(1), made(2));
        const { settleRefund } = await recovery();
        for (let round = 0; round < 5; round++) {
          await Promise.allSettled([1, 2, 1, 2].map((n) => settleRefund(orgId, { purchaseId: id, outcome: "SENT", evidence, stripeRefundId: made(n).id }, actor)));
        }
        expect(await ledger("REFUND")).toHaveLength(1);
        expect(await minutes()).toBe(600);
      });

      it("cancelling a halfway refund leaves Stripe's own refunds on the review list", async () => {
        await recordPurchase(stripe.pay((await start()).url));
        const [{ id, providerPaymentIntentId: pi }] = await purchases();
        const { flagMoneyReturned } = await import("../payment-review");
        await flagMoneyReturned({ organizationId: orgId, stripeConnectedAccountId: ACCOUNT, providerPaymentIntentId: pi, returnedCents: 5_000 });
        await stoppedHalfway(id);
        stripe.fail.accountLost = true;
        const { settleRefund } = await recovery();
        await settleRefund(orgId, { purchaseId: id, outcome: "NOT_SENT", evidence }, actor);
        expect((await flags()).map((f: { sourceType: string; status: string }) => [f.sourceType, f.status])).toEqual([["stripeRefund", "OPEN"]]);
      });

      it("an officer can't refund their own family's payment", async () => {
        await recordPurchase(stripe.pay((await start()).url));
        const [{ id }] = await purchases();
        const parent = await prisma.user.create({ data: { email: `own-${householdId}@example.test`, passwordHash: "not-real" } });
        await prisma.ptaHouseholdAdult.create({ data: { organizationId: orgId, householdId, userId: parent.id, name: "Officer Parent" } });
        const { refundPurchasedHours } = await import("../corrections");
        await expect(refundPurchasedHours(orgId, id, { refundMinutes: 600, refundAmountCents: 12_500, refundedSoFarCents: 0, reason: "test" }, { userId: parent.id })).rejects.toMatchObject({ code: "PTA_SELF_APPROVAL_FORBIDDEN" });
        expect(stripe.refunds).toHaveLength(0);
        expect(await minutes()).toBe(1200);
      });

      it("refuses a refund whose amount, payment or size doesn't match Stripe", async () => {
        await recordPurchase(stripe.pay((await start()).url));
        const [{ id, providerPaymentIntentId: pi }] = await purchases();
        stripe.refunds.push({ id: `re_small${householdId}`, payment_intent: pi, amount: 5_000, metadata: {}, status: "succeeded" });
        stripe.refunds.push({ id: `re_elsewhere${householdId}`, payment_intent: "pi_someone_else", amount: 12_500, metadata: {}, status: "succeeded" });
        stripe.refunds.push({ id: `re_failed${householdId}`, payment_intent: pi, amount: 12_500, metadata: {}, status: "failed" });
        const { settleRefund } = await recovery();
        const direct = (stripeRefundId: string, refundAmountCents = 12_500, refundMinutes = 600) =>
          settleRefund(orgId, { purchaseId: id, outcome: "SENT", evidence, stripeRefundId, refundMinutes, refundAmountCents }, actor);
        await expect(direct(`re_small${householdId}`)).rejects.toThrow(/different amount/);
        await expect(direct(`re_elsewhere${householdId}`)).rejects.toThrow(/no such refund/);
        await expect(direct(`re_failed${householdId}`)).rejects.toThrow(/no such refund/);
        await expect(direct(`re_small${householdId}`, 30_000)).rejects.toThrow(/can't be more/);
        await expect(direct(`re_small${householdId}`, 5_000, 1_300)).rejects.toThrow(/can't be more/);
        expect(await minutes()).toBe(1200);
      });

      it("a refund through Stripe and a refund settled by hand at once never refund more than was paid", async () => {
        await recordPurchase(stripe.pay((await start()).url));
        const [{ id, providerPaymentIntentId: pi }] = await purchases();
        stripe.refunds.push({ id: `re_hand${householdId}`, payment_intent: pi, amount: 25_000, metadata: {}, status: "succeeded" });
        const { settleRefund } = await recovery();
        const { refundPurchasedHours } = await import("../corrections");
        await Promise.allSettled([
          refundPurchasedHours(orgId, id, { refundMinutes: 1200, refundAmountCents: 25_000, refundedSoFarCents: 0, reason: "moved" }, actor),
          settleRefund(orgId, { purchaseId: id, outcome: "SENT", evidence, stripeRefundId: `re_hand${householdId}`, refundMinutes: 1200, refundAmountCents: 25_000 }, actor),
        ]);
        const [row] = await purchases();
        expect(row.refundedAmountCents).toBeLessThanOrEqual(25_000);
        const refunds = await ledger("REFUND");
        expect(refunds.reduce((s: number, e: { amountCents: number }) => s + e.amountCents, 0)).toBe(row.refundedAmountCents);
      });
    });

    describe("daily check", () => {
      it("leaves a bank payment that is still processing alone, every day", async () => {
        const { page } = await stale();
        Object.assign(page, { status: "complete", payment_status: "unpaid", payment_intent: { id: `pi_${page.id}`, status: "processing" } });
        await daily();
        await daily();
        expect((await purchases())[0].status).toBe("PENDING");
        expect(await flags()).toHaveLength(0);
        expect(await minutes()).toBe(0);
      });

      it("closes a bank payment that failed without a message, once", async () => {
        const { page } = await stale();
        Object.assign(page, { status: "complete", payment_status: "unpaid", payment_intent: { id: `pi_${page.id}`, status: "requires_payment_method" } });
        expect(await daily()).toMatchObject({ closed: 1, credited: 0 });
        expect(await daily()).toMatchObject({ closed: 0, credited: 0 });
        expect((await purchases())[0].status).toBe("FAILED");
      });

      it("reports each new partial refund made in Stripe once, and never takes hours back by itself", async () => {
        const page = stripe.pay((await start()).url);
        await recordPurchase(page);
        const refund = (n: number, amount: number) => stripe.refunds.push({ id: `re_part${n}${householdId}`, payment_intent: page.payment_intent as string, amount, metadata: {}, status: "succeeded" });
        refund(1, 5_000);
        await daily();
        await daily();
        expect(await flags()).toHaveLength(1);
        refund(2, 2_500);
        await daily();
        await daily();
        expect((await flags()).map((f: { sourceId: string }) => f.sourceId).sort()).toEqual([`${page.payment_intent}:5000`, `${page.payment_intent}:7500`]);
        expect(await minutes()).toBe(1200);
      });

      it("doesn't report a problem again once an officer resolved it", async () => {
        const page = stripe.pay((await start()).url);
        await recordPurchase(page);
        stripe.disputes.push({ id: `dp_${page.id}`, payment_intent: page.payment_intent as string, amount: 25_000 });
        await daily();
        const [flag] = await flags();
        const { resolveReviewFlag } = await import("../corrections");
        await resolveReviewFlag(orgId, flag.id, "Won the dispute", actor);
        await daily();
        await daily();
        expect((await flags()).map((f: { status: string }) => f.status)).toEqual(["RESOLVED"]);
      });

      it("credits a page paid once, however many times the message and the check arrive", async () => {
        const page = stripe.pay((await start()).url);
        await deliver(page, `evt_a_${page.id}`);
        await deliver(page, `evt_a_${page.id}`);
        await deliver(page, `evt_b_${page.id}`);
        await daily();
        await daily();
        expect(await ledgerCount()).toEqual({ purchase: 1, paid: 1, refund: 0 });
      });

      it("never credits a refunded purchase again", async () => {
        const page = stripe.pay((await start()).url);
        await recordPurchase(page);
        const { refundPurchasedHours } = await import("../corrections");
        await refundPurchasedHours(orgId, (await purchases())[0].id, { refundMinutes: 1200, refundAmountCents: 25_000, refundedSoFarCents: 0, reason: "moved" }, actor);
        await daily();
        await daily();
        expect(await minutes()).toBe(0);
        expect(await ledgerCount()).toEqual({ purchase: 1, paid: 1, refund: 1 });
      });

      it("does nothing while volunteer hours are switched off, and skips organizations not on the pilot list", async () => {
        const ours = await stale();
        stripe.pay(ours.page.url);
        const theirs = await otherStale();
        stripe.pay(theirs.page.url);
        switches.platform = false;
        try {
          expect(await daily()).toMatchObject({ checked: 0, skipped: expect.any(String) });
          expect((await purchases())[0].status).toBe("PENDING");
          switches.platform = true;
          switches.blocked.add(other.orgId);
          await daily();
          expect((await purchases())[0].status).toBe("COMPLETED");
          expect(await prisma.ptaVolunteerBuyoutPurchase.findUnique({ where: { id: theirs.id } })).toMatchObject({ status: "PENDING" });
        } finally {
          switches.platform = true;
          switches.blocked.clear();
        }
      });

      it("one item that can't be handled doesn't stop the others", async () => {
        const half = { refundedAmountCents: 12_500, refundedMinutes: 600 };
        await recordPurchase(stripe.pay((await start()).url));
        await prisma.ptaVolunteerBuyoutPurchase.updateMany({ where: { householdId }, data: half });
        const theirs = await otherStale();
        await prisma.ptaVolunteerBuyoutPurchase.update({ where: { id: theirs.id }, data: { status: "COMPLETED", completedAt: new Date(), totalCents: 30_000, hoursElectedMinutes: 1200, ...half } });
        const name = `no_flag_${householdId}`;
        await prisma.$executeRawUnsafe(`ALTER TABLE "PtaVolunteerReviewFlag" ADD CONSTRAINT "${name}" CHECK ("householdId" <> '${householdId}') NOT VALID`);
        try {
          expect((await daily()).failed).toBeGreaterThan(0);
        } finally {
          await prisma.$executeRawUnsafe(`ALTER TABLE "PtaVolunteerReviewFlag" DROP CONSTRAINT "${name}"`);
        }
        expect(await prisma.ptaVolunteerReviewFlag.findMany({ where: { organizationId: other.orgId, sourceType: "buyoutRefundUnfinished" } })).toHaveLength(1);
        await prisma.ptaVolunteerReviewFlag.deleteMany({ where: { organizationId: other.orgId } });
      });

      it("keeps organizations apart: one's lost account changes nothing for the other", async () => {
        const ours = await stale();
        stripe.pay(ours.page.url);
        const theirs = await otherStale();
        stripe.fail.lostAccounts.add(other.account);
        await daily();
        await daily();
        expect((await purchases())[0].status).toBe("COMPLETED");
        expect(await flags()).toHaveLength(0);
        expect(await prisma.ptaVolunteerBuyoutPurchase.findUnique({ where: { id: theirs.id } })).toMatchObject({ status: "PENDING" });
        const theirFlags = await prisma.ptaVolunteerReviewFlag.findMany({ where: { organizationId: other.orgId } });
        expect(theirFlags).toHaveLength(1);
        expect(theirFlags[0]).toMatchObject({ householdId: other.householdId, sourceType: "paymentUnchecked" });
        await prisma.ptaVolunteerReviewFlag.deleteMany({ where: { organizationId: other.orgId } });
      });
    });

    describe("review list", () => {
      it("puts a problem found twice at the same moment on the list once", async () => {
        const { flagPayment } = await import("../payment-review");
        const input = { organizationId: orgId, requirementPeriodId: periodId, householdId, description: "Check this payment", sourceType: "stripeRefund", sourceId: `pi_same${householdId}:500` };
        await Promise.all(Array.from({ length: 10 }, () => flagPayment(input)));
        expect(await flags()).toHaveLength(1);
      });

      it("keeps an audit row for each item a settlement resolves", async () => {
        const { id } = await stale();
        stripe.fail.accountLost = true;
        await daily();
        const [flag] = await flags();
        const { settlePayment } = await recovery();
        await settlePayment(orgId, { kind: "purchase", id, outcome: "NOT_PAID", evidence }, actor);
        expect((await flags())[0].status).toBe("RESOLVED");
        const rows = await prisma.auditEvent.findMany({ where: { organizationId: orgId, action: "pta.volunteer_hours.review_flag_resolved", resourceId: flag.id } });
        expect(rows).toHaveLength(1);
        // Resolved by the officer whose approval made the change.
        expect(rows[0]).toMatchObject({ actorId: checker.userId });
      });
    });

    describe("officer list", () => {
      it("tells payments Stripe confirmed from ones an officer entered, and shows unfinished refunds, charges and a cut-off list", async () => {
        const { listVolunteerPayments, settlePayment } = await recovery();
        const mine = async (now = Date.now()) => {
          const all = await listVolunteerPayments(orgId, periodId, now);
          return { ...all, history: all.history.filter((h) => h.family === all.history.find((x) => x.id === lostId)?.family) };
        };
        const { id: lostId } = await stale();
        stripe.fail.accountLost = true;
        await settlePayment(orgId, { kind: "purchase", id: lostId, outcome: "PAID", evidence, stripePaymentId: `pi_seen${householdId}` }, actor);
        stripe.fail.accountLost = false;
        expect((await mine()).history.find((h) => h.id === lostId)).toMatchObject({ status: "COMPLETED", confirmation: "MANUALLY_VERIFIED" });

        await prisma.ptaVolunteerBuyoutPurchase.update({ where: { id: lostId }, data: { refundedAmountCents: 5_000, refundedMinutes: 60 } });
        expect((await mine()).history.find((h) => h.id === lostId)).toMatchObject({ refundedCents: 5_000, unconfirmedRefundCents: 5_000, failedRefundCents: 0, refundDoneCents: 0 });

        const { id: chargeId } = await newCharge();
        await (await assess()).recordOfflineVolunteerAssessmentPayment(orgId, chargeId, { paymentMethod: "CHECK", reference: "2201" }, actor);
        const neighbour = await prisma.ptaHousehold.create({ data: { organizationId: orgId, displayName: `Neighbour ${householdId}`, status: "ACTIVE", schoolYear: "2026-2027" } });
        const { batchId } = await charge(chargeId);
        const line = await prisma.ptaVolunteerAssessmentLine.create({
          data: { organizationId: orgId, batchId, householdId: neighbour.id, adjustedRequiredMinutes: 1200, verifiedMinutes: 1080, purchasedMinutes: 0, creditMinutes: 0, waivedMinutes: 0, remainingMinutes: 120, assessmentCents: 3_000 },
        });
        const { id: owed } = await prisma.ptaVolunteerAssessmentCharge.create({ data: { organizationId: orgId, requirementPeriodId: periodId, householdId: neighbour.id, batchId, lineId: line.id, amountCents: 3_000 } });
        const charges = (await mine()).charges;
        expect(charges.find((c) => c.id === chargeId)).toMatchObject({ status: "PAID", method: "CHECK", reference: "2201", confirmation: "OFFLINE" });
        expect(charges.find((c) => c.id === owed)).toMatchObject({ status: "PENDING", cents: 3_000, confirmation: null });

        expect((await mine()).truncated).toBe(false);
        const [row] = await purchases();
        await prisma.ptaVolunteerBuyoutPurchase.createMany({
          data: Array.from({ length: 201 }, (_, i) => ({ ...row, id: `t_${row.id}_${i}`, status: "FAILED", providerSessionId: null, providerPaymentIntentId: null, pendingPaymentId: null })),
        });
        expect((await listVolunteerPayments(orgId, periodId)).truncated).toBe(true);
      });


      it("shows an officer-entered payment as confirmed once Stripe confirms the same payment, and flags a different one", async () => {
        const { listVolunteerPayments, settlePayment } = await recovery();
        const confirmationOf = async (id: string) => (await listVolunteerPayments(orgId, periodId)).history.find((h) => h.id === id)?.confirmation;
        const { id, page } = await stale();
        stripe.fail.accountLost = true;
        const real = `pi_real${householdId}`;
        await settlePayment(orgId, { kind: "purchase", id, outcome: "PAID", evidence, stripePaymentId: real }, actor);
        expect(await confirmationOf(id)).toBe("MANUALLY_VERIFIED");
        stripe.fail.accountLost = false;
        stripe.pay(page.url);
        page.payment_intent = real;
        await deliver(page);
        await deliver(page, `evt_again_${page.id}`);
        expect(await confirmationOf(id)).toBe("STRIPE");
        expect(await prisma.auditEvent.count({ where: { organizationId: orgId, action: "pta.volunteer_hours.payment_confirmed_by_stripe", resourceId: id } })).toBe(1);

        householdId = (await prisma.ptaHousehold.create({ data: { organizationId: orgId, displayName: `Other ${Math.random()}`, status: "ACTIVE", schoolYear: "2026-2027" } })).id;
        const second = await stale();
        stripe.fail.accountLost = true;
        await settlePayment(orgId, { kind: "purchase", id: second.id, outcome: "PAID", evidence, stripePaymentId: `pi_typo${householdId}` }, actor);
        stripe.fail.accountLost = false;
        stripe.pay(second.page.url);
        await deliver(second.page);
        expect(await confirmationOf(second.id)).toBe("MANUALLY_VERIFIED");
        expect((await flags()).map((f: { sourceType: string }) => f.sourceType)).toEqual(["paymentIdMismatch"]);
        expect((await listVolunteerPayments(orgId, periodId)).history.find((h) => h.id === second.id)?.needsReview).toBe(true);
      });

      it("an officer pressing 'paid' twice never makes the payment look confirmed by Stripe", async () => {
        const { listVolunteerPayments, settlePayment } = await recovery();
        for (let n = 0; n < 6; n++) {
          householdId = (await prisma.ptaHousehold.create({ data: { organizationId: orgId, displayName: `Twice ${n} ${Math.random()}`, status: "ACTIVE", schoolYear: "2026-2027" } })).id;
          stripe.fail.accountLost = false;
          const { id } = await stale();
          stripe.fail.accountLost = true;
          const press = () => settlePayment(orgId, { kind: "purchase", id, outcome: "PAID", evidence, stripePaymentId: `pi_twice${n}${householdId}` }, actor);
          await Promise.allSettled([press(), press(), press()]);
          // A second press that passed its checks just before the first one finished, as the settle code calls it.
          const [row] = await purchases();
          await (await lib()).recordVolunteerBuyoutPurchase({
            organizationId: orgId,
            purchaseId: id,
            stripeConnectedAccountId: ACCOUNT,
            amountTotalCents: row.totalCents,
            providerPaymentIntentId: `pi_twice${n}${householdId}`,
            providerSessionId: row.providerSessionId,
            onlyPending: true,
          });
          expect(await prisma.auditEvent.count({ where: { organizationId: orgId, action: "pta.volunteer_hours.payment_confirmed_by_stripe", resourceId: id } })).toBe(0);
          expect((await listVolunteerPayments(orgId, periodId)).history.find((h) => h.id === id)?.confirmation).toBe("MANUALLY_VERIFIED");
        }
      });

      it("Stripe's confirmation of an officer-entered payment is kept once, and never lost to timing", async () => {
        const { listVolunteerPayments, settlePayment } = await recovery();
        for (let n = 0; n < 8; n++) {
          householdId = (await prisma.ptaHousehold.create({ data: { organizationId: orgId, displayName: `Confirm ${n} ${Math.random()}`, status: "ACTIVE", schoolYear: "2026-2027" } })).id;
          stripe.fail.accountLost = false;
          const { id, page } = await stale();
          const real = `pi_conf${n}${householdId}`;
          stripe.pay(page.url);
          page.payment_intent = real;
          stripe.fail.accountLost = true;
          const officer = settlePayment(orgId, { kind: "purchase", id, outcome: "PAID", evidence, stripePaymentId: real }, actor);
          await Promise.allSettled([officer, ...Array.from({ length: 4 }, (_, i) => deliver(page, `evt_conf_${i}_${page.id}`))]);
          const officerAnswered = (await officer.then(() => true).catch(() => false));
          const confirmations = await prisma.auditEvent.count({ where: { organizationId: orgId, action: "pta.volunteer_hours.payment_confirmed_by_stripe", resourceId: id } });
          expect(confirmations, `round ${n}`).toBe(officerAnswered ? 1 : 0);
          expect((await listVolunteerPayments(orgId, periodId)).history.find((h) => h.id === id)?.confirmation, `round ${n}`).toBe("STRIPE");
          expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength(1);
        }
      });

      it("a charge whose officer-entered payment ID differs from Stripe's goes on the review list as such", async () => {
        const { id } = await newCharge();
        const page = stripe.pay((await startCharge(id)).url);
        page.payment_intent = `pi_real${householdId}`;
        await prisma.pendingPayment.updateMany({ where: { stripeSessionId: page.id }, data: { createdAt: new Date(Date.now() - 3 * 60 * 60_000) } });
        stripe.fail.accountLost = true;
        const { settlePayment } = await recovery();
        await settlePayment(orgId, { kind: "charge", id, outcome: "PAID", evidence, stripePaymentId: `pi_typo${householdId}` }, actor);
        stripe.fail.accountLost = false;
        await deliver(page);
        expect((await flags()).map((f: { sourceType: string }) => f.sourceType)).toEqual(["paymentIdMismatch"]);
        expect(await ledger("PAYMENT_ELECTRONIC")).toHaveLength(1);
      });

      it("a charge settled as not paid and then paid by cheque refuses a late 'paid' as already paid", async () => {
        const { id } = await newCharge();
        const page = stripe.pay((await startCharge(id)).url);
        await prisma.pendingPayment.updateMany({ where: { stripeSessionId: page.id }, data: { createdAt: new Date(Date.now() - 3 * 60 * 60_000) } });
        stripe.fail.accountLost = true;
        const { settlePayment } = await recovery();
        await settlePayment(orgId, { kind: "charge", id, outcome: "NOT_PAID", evidence }, actor);
        await (await assess()).recordOfflineVolunteerAssessmentPayment(orgId, id, { paymentMethod: "CHECK", reference: "3301" }, actor);
        await expect(settlePayment(orgId, { kind: "charge", id, outcome: "PAID", evidence, stripePaymentId: `pi_late${householdId}` }, actor)).rejects.toMatchObject({
          ...BUSY,
          message: expect.stringMatching(/already paid offline/),
        });
      });

      it("marks a charge whose payment needs checking", async () => {
        const { id } = await newCharge();
        const page = stripe.pay((await startCharge(id)).url);
        page.amount_total = 100;
        await recordCharge(page);
        const { listVolunteerPayments } = await recovery();
        expect((await listVolunteerPayments(orgId, periodId)).charges.find((c) => c.id === id)).toMatchObject({ status: "PENDING", needsReview: true });
      });

      it("reads refunds for the whole list at once, not once per purchase", async () => {
        await recordPurchase(stripe.pay((await start()).url));
        const [row] = await purchases();
        await prisma.ptaVolunteerBuyoutPurchase.createMany({
          data: Array.from({ length: 25 }, (_, i) => ({ ...row, id: `r_${row.id}_${i}`, providerSessionId: null, providerPaymentIntentId: null, pendingPaymentId: null, refundedAmountCents: 1_000, refundedMinutes: 60 })),
        });
        const { listVolunteerPayments } = await recovery();
        // Counts every query the list makes, at the database client.
        let queries = 0;
        const counted = prisma.$extends({ query: { $allOperations: ({ args, query }: { args: unknown; query: (a: unknown) => Promise<unknown> }) => ((queries += 1), query(args)) } });
        const real = await import("@/lib/prisma");
        const original = real.prisma;
        Object.defineProperty(real, "prisma", { value: counted, configurable: true, writable: true });
        try {
          const list = await listVolunteerPayments(orgId, periodId, Date.now() + 60 * 60_000);
          expect(list.unfinishedRefunds.filter((r) => r.purchaseId.startsWith(`r_${row.id}`))).toHaveLength(25);
        } finally {
          Object.defineProperty(real, "prisma", { value: original, configurable: true, writable: true });
        }
        // A fixed number of queries, whatever the number of purchases (one each would make almost 40).
        expect(queries).toBeLessThan(26);
      });

      it("marks a charge with a payment ID that differs from Stripe's as needing review", async () => {
        const { id } = await newCharge();
        await prisma.ptaVolunteerReviewFlag.create({ data: { organizationId: orgId, requirementPeriodId: periodId, householdId, flagType: "PAYMENT_NEEDS_REVIEW", description: "x", sourceType: "paymentIdMismatch", sourceId: id } });
        const neighbour = await prisma.ptaHousehold.create({ data: { organizationId: orgId, displayName: `N ${Math.random()}`, status: "ACTIVE", schoolYear: "2026-2027" } });
        await prisma.ptaVolunteerReviewFlag.create({ data: { organizationId: orgId, requirementPeriodId: periodId, householdId: neighbour.id, flagType: "PAYMENT_NEEDS_REVIEW", description: "x", sourceType: "paymentIdMismatch", sourceId: "some-other-charge" } });
        const { listVolunteerPayments } = await recovery();
        expect((await listVolunteerPayments(orgId, periodId)).charges.find((c) => c.id === id)?.needsReview).toBe(true);
      });

      it("lists every payment and refund that needs an answer, however many newer payments there are", async () => {
        const { id: waiting } = await stale(30);
        const [row] = await purchases();
        await prisma.ptaVolunteerBuyoutPurchase.create({
          data: { ...row, id: `half_${row.id}`, status: "COMPLETED", providerSessionId: null, providerPaymentIntentId: `pi_half${row.id}`, pendingPaymentId: null, refundedAmountCents: 12_500, refundedMinutes: 600, createdAt: new Date(Date.now() - 30 * 60 * 60_000), updatedAt: new Date(Date.now() - 60 * 60_000) },
        });
        await prisma.ptaVolunteerBuyoutPurchase.createMany({
          data: Array.from({ length: 201 }, (_, i) => ({ ...row, id: `n_${row.id}_${i}`, status: "FAILED", providerSessionId: null, providerPaymentIntentId: null, pendingPaymentId: null, createdAt: new Date() })),
        });
        const { listVolunteerPayments } = await recovery();
        const list = await listVolunteerPayments(orgId, periodId);
        expect(list.truncated).toBe(true);
        expect(list.toSettle.map((p) => p.id)).toContain(waiting);
        expect(list.unfinishedRefunds.map((r) => r.purchaseId)).toContain(`half_${row.id}`);
      });

      it("shows each payment's state, and only what needs an answer under 'to settle'", async () => {
        const { recordOfflineVolunteerBuyoutPurchase } = await lib();
        const cash = await recordOfflineVolunteerBuyoutPurchase(orgId, periodId, householdId, { electionType: "PARTIAL_BUYOUT", hoursElectedMinutes: 120, paymentMethod: "CASH" }, actor);
        const cheque = await recordOfflineVolunteerBuyoutPurchase(orgId, periodId, householdId, { electionType: "PARTIAL_BUYOUT", hoursElectedMinutes: 60, paymentMethod: "CHECK", reference: "1042" }, actor);
        const { refundPurchasedHours } = await import("../corrections");
        await refundPurchasedHours(orgId, cash.id, { refundMinutes: 60, refundAmountCents: 1_500, refundedSoFarCents: 0, reason: "partly entered by mistake" }, actor);
        const fresh = await start({ electionType: "PARTIAL_BUYOUT", hoursElectedMinutes: 60 });
        const { listVolunteerPayments } = await recovery();
        const now = await listVolunteerPayments(orgId, periodId);
        const mine = (id: string) => now.history.find((h) => h.id === id);
        expect(mine(cash.id)).toMatchObject({ status: "COMPLETED", method: "CASH", minutes: 120, cents: 3_000, refundedCents: 1_500, refundedMinutes: 60 });
        expect(mine(cheque.id)).toMatchObject({ status: "COMPLETED", method: "CHECK", reference: "1042" });
        expect(now.history.find((h) => h.id === pageOf(fresh.url).metadata.buyoutPurchaseId)).toMatchObject({ status: "PENDING" });
        expect(now.toSettle.filter((p) => p.family === now.history[0].family)).toHaveLength(0);
        const later = await listVolunteerPayments(orgId, periodId, Date.now() + 3 * 60 * 60_000);
        expect(later.toSettle.filter((p) => p.family === now.history[0].family)).toMatchObject([{ state: "UNCONFIRMED", cents: 1_500 }]);
        const totals = await (await import("../ledger")).getHouseholdLedgerTotals(orgId, periodId, householdId);
        expect(totals).toMatchObject({ purchasedMinutes: 120, paidOfflineCents: 4_500, refundedCents: 1_500 });
      });
    });
  });

  /** A refund counted on the purchase whose hours were never taken back, a while ago. */
  async function stoppedHalfway(id: string) {
    await prisma.ptaVolunteerBuyoutPurchase.update({ where: { id }, data: { refundedAmountCents: 12_500, refundedMinutes: 600 } });
    await prisma.$executeRaw`UPDATE "PtaVolunteerBuyoutPurchase" SET "updatedAt" = now() - interval '1 hour' WHERE id = ${id}`;
  }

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
