import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An organization's billing from free trial to cancellation, through the real
 * webhook and add-on routes with a real database. Stripe is an in-memory
 * stand-in that holds "what Stripe currently says"; no Stripe account is used.
 * Retries, duplicates and late events: stage1-stripe-*.integration.test.ts.
 * Same database rules as stage1-communication-faults.integration.test.ts.
 *
 * `it.fails` marks a fault that is known and not yet repaired. It turns red
 * as soon as the fault is gone, and must then become an ordinary test.
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";
const SECRET = "whsec_lifecycle_fixture";
const PRICES = {
  STRIPE_PRICE_PTA_MONTHLY: "price_life_month",
  STRIPE_PRICE_PTA_YEARLY: "price_life_year",
  STRIPE_PRICE_SMS_ADDON_MONTHLY: "price_life_sms",
};

type Sub = Record<string, unknown> & { items: { data: { id: string; quantity: number; price: { id: string } }[] } };
const stripeTruth = new Map<string, Sub>();
const { session } = vi.hoisted(() => ({ session: { organizationId: "", userId: "" } }));
vi.mock("stripe", async () => {
  const actual = await vi.importActual<typeof import("stripe")>("stripe");
  class FakeStripe {
    static webhooks = actual.default.webhooks;
    static errors = actual.default.errors;
    webhooks = actual.default.webhooks;
    subscriptions = { retrieve: async (id: string) => structuredClone(stripeTruth.get(id)) };
    subscriptionItems = {
      create: async ({ subscription, price }: { subscription: string; price: string }) => {
        const sub = stripeTruth.get(subscription)!;
        // Stripe's rule for the API version this code uses (2024-06-20).
        if (sub.items.data.some((item) => item.price.id === "price_life_year")) {
          throw Object.assign(new Error("Subscription items must bill on the same interval"), { statusCode: 400 });
        }
        const item = { id: `si_sms_${subscription}`, quantity: 1, price: { id: price } };
        sub.items.data.push(item);
        return item;
      },
      del: async (id: string) => {
        for (const sub of stripeTruth.values()) sub.items.data = sub.items.data.filter((item) => item.id !== id);
      },
    };
  }
  return { default: FakeStripe };
});
vi.mock("@/lib/auth-guards", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  requirePermission: async () => ({ session: { userId: session.userId, userEmail: "owner@example.org" }, organizationId: session.organizationId }),
}));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
vi.mock("@/lib/env", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getServerEnv: () => ({ STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: SECRET, NEXTAUTH_URL: "https://portal.test" }),
}));
const texts: string[] = [];
const { mails, mailFails } = vi.hoisted(() => ({ mails: [] as { to: string; subject: string; text: string }[], mailFails: { count: 0 } }));
vi.mock("@/lib/mail", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  sendEmail: async (input: { to: string; subject: string; text: string }) => {
    if (mailFails.count > 0) {
      mailFails.count -= 1;
      throw new Error("simulated: mail provider unavailable");
    }
    mails.push(input);
  },
}));
vi.mock("@/lib/sms", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  sendSms: async ({ body }: { body: string }) => {
    texts.push(body);
    return { sent: true, skipped: false, outcome: "sent", providerMessageId: `SM${texts.length}` };
  },
  isSmsConfigured: async () => true,
}));

describe.skipIf(!RUN)("billing from trial to cancellation — real database", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  let webhook: (request: Request) => Promise<Response>;
  let addOn: typeof import("@/app/api/billing/sms-addon/route");
  let resolveOrganizationAccess: (typeof import("@/lib/subscription-gate"))["resolveOrganizationAccess"];
  let getSmsEntitlement: (typeof import("@/lib/sms-entitlement"))["getSmsEntitlement"];
  const tag = `life${Date.now().toString(36)}`;
  let seq = 0;
  const DAY = 86_400;
  const now = Math.floor(Date.now() / 1000);

  async function deliver(type: string, object: unknown) {
    const body = JSON.stringify({ id: `evt_${tag}_${++seq}`, type, created: now + seq, data: { object } });
    const header = Stripe.webhooks.generateTestHeaderString({ payload: body, secret: SECRET });
    const response = await webhook(new Request("https://portal.test/x", { method: "POST", headers: { "stripe-signature": header }, body }));
    expect(response.status).toBe(200);
  }
  const makeOrg = (trialEndsAt: Date | null = null) =>
    prisma.organization.create({ data: { slug: `${tag}-${++seq}`, name: "Lifecycle Example", primaryVertical: "PTA", plan: "free", trialEndsAt } });
  const org = (id: string) => prisma.organization.findUniqueOrThrow({ where: { id } });
  const sms = (organizationId: string) => prisma.organizationSmsSettings.findUniqueOrThrow({ where: { organizationId } });

  /** What Checkout leaves behind at Stripe, and the event it sends. */
  async function subscribe(organizationId: string, interval: "month" | "year") {
    const id = `sub_${tag}_${++seq}`;
    const price = interval === "year" ? "price_life_year" : "price_life_month";
    stripeTruth.set(id, {
      id, object: "subscription", status: "active", customer: `cus_${id}`, cancel_at_period_end: false,
      current_period_start: now, current_period_end: now + (interval === "year" ? 365 : 30) * DAY,
      items: { data: [{ id: `si_${id}`, quantity: 1, price: { id: price } }] }, metadata: { organizationId },
    });
    await deliver("checkout.session.completed", { id: `cs_${id}`, mode: "subscription", subscription: id, payment_status: "paid", metadata: { organizationId } });
    return id;
  }
  async function change(id: string, over: Record<string, unknown>, type = "customer.subscription.updated") {
    stripeTruth.set(id, { ...stripeTruth.get(id)!, ...over });
    await deliver(type, stripeTruth.get(id));
  }
  const buyTexts = (organizationId: string) => {
    session.organizationId = organizationId;
    return addOn.POST();
  };

  beforeAll(async () => {
    for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    Object.assign(process.env, PRICES);
    ({ prisma } = await import("@/lib/prisma"));
    ({ POST: webhook } = await import("@/app/api/webhooks/stripe/route"));
    addOn = await import("@/app/api/billing/sms-addon/route");
    ({ resolveOrganizationAccess } = await import("@/lib/subscription-gate"));
    ({ getSmsEntitlement } = await import("@/lib/sms-entitlement"));
    session.userId = (await prisma.user.create({ data: { email: `${tag}@example.org`, passwordHash: "not-a-real-hash" } })).id;
    // Whichever settings row the application reads, not one of our own naming.
    const { getPlatformSmsSettings } = await import("@/lib/sms-credentials");
    await prisma.platformSmsSettings.update({ where: { id: (await getPlatformSmsSettings()).id }, data: { orgMessagingEnabled: true } });
  });
  beforeEach(() => {
    texts.length = 0;
  });
  afterAll(async () => {
    await prisma?.stripeWebhookEvent.deleteMany({ where: { stripeEventId: { startsWith: `evt_${tag}` } } });
    await prisma?.stripeProcessedEffect.deleteMany({ where: { stripeEventId: { startsWith: `evt_${tag}` } } });
    await prisma?.organizationMembership.deleteMany({ where: { organization: { slug: { startsWith: tag } } } });
    await prisma?.organization.deleteMany({ where: { slug: { startsWith: tag } } });
    await prisma?.user.deleteMany({ where: { OR: [{ id: session.userId }, { email: { endsWith: `.${tag}@example.org` } }] } });
    await prisma?.$disconnect();
  });

  it("a trial gives access until its last moment, and a subscription restores it", async () => {
    const { id } = await makeOrg(new Date((now + DAY) * 1000));
    expect((await resolveOrganizationAccess(id)).allowed).toBe(true);
    expect(await resolveOrganizationAccess(id, new Date((now + DAY) * 1000))).toMatchObject({ allowed: false, reason: "TRIAL_EXPIRED" });
    await subscribe(id, "month");
    expect((await resolveOrganizationAccess(id, new Date((now + 2 * DAY) * 1000))).allowed).toBe(true);
  });

  it("a trial organization can't buy texts before it has a paid plan", async () => {
    const { id } = await makeOrg(new Date((now + DAY) * 1000));
    expect((await buyTexts(id)).status).toBe(400);
    expect(await getSmsEntitlement(id)).toMatchObject({ allowed: false, code: "ADD_ON_REQUIRED" });
  });

  it.each([["month", "pta_monthly"], ["year", "pta_annual"]] as const)("subscribing by the %s gives the right plan and renews", async (interval, plan) => {
    const { id } = await makeOrg();
    const sub = await subscribe(id, interval);
    expect((await org(id)).plan).toBe(plan);
    const end = now + 800 * DAY;
    await change(sub, { current_period_start: end - DAY, current_period_end: end });
    await deliver("invoice.paid", { id: `in_${sub}`, subscription: sub, amount_paid: 4900, currency: "usd" });
    expect((await prisma.subscription.findUniqueOrThrow({ where: { stripeSubscriptionId: sub } })).currentPeriodEnd?.getTime()).toBe(end * 1000);
    expect((await org(id)).plan).toBe(plan);
  });

  it("buying texts turns them on once; renewal restores the allowance; removal turns them off", async () => {
    const { id } = await makeOrg();
    const sub = await subscribe(id, "month");
    expect((await buyTexts(id)).status).toBe(200);
    expect((await buyTexts(id)).status).toBe(400);
    expect(stripeTruth.get(sub)!.items.data).toHaveLength(2);
    expect((await getSmsEntitlement(id)).allowed).toBe(true);

    const { smsMonthlyLimit } = await sms(id);
    await prisma.organizationSmsSettings.update({ where: { organizationId: id }, data: { smsUsedThisPeriod: smsMonthlyLimit } });
    expect(await getSmsEntitlement(id)).toMatchObject({ allowed: false, code: "ALLOWANCE_REACHED" });
    await change(sub, { current_period_start: now + 30 * DAY, current_period_end: now + 60 * DAY });
    expect(await getSmsEntitlement(id)).toMatchObject({ allowed: true, remaining: smsMonthlyLimit });

    expect((await addOn.DELETE()).status).toBe(200);
    expect((await getSmsEntitlement(id)).allowed).toBe(false);
  });

  describe("seven days of grace after a failed renewal", () => {
    const DAY_MS = 86_400_000;
    const later = (days: number) => new Date(Date.now() + days * DAY_MS);
    const subRow = (id: string) => prisma.subscription.findUniqueOrThrow({ where: { stripeSubscriptionId: id } });
    async function withOwner(organizationId: string) {
      const user = await prisma.user.create({ data: { email: `owner.${++seq}.${tag}@example.org`, passwordHash: "not-a-real-hash" } });
      await prisma.organizationMembership.create({ data: { organizationId, userId: user.id, role: "ORG_OWNER" } });
      return user.email;
    }

    it("a failed renewal keeps the plan and texts for seven days and tells the owner once", async () => {
      const { id } = await makeOrg();
      const owner = await withOwner(id);
      const sub = await subscribe(id, "month");
      await buyTexts(id);
      mails.length = 0;
      await change(sub, { status: "past_due" });
      await deliver("invoice.payment_failed", { id: `in_${sub}`, subscription: sub, amount_due: 4900, status: "open" });

      const access = await resolveOrganizationAccess(id);
      expect(access).toMatchObject({ allowed: true, subscriptionStatus: "past_due" });
      expect(access.graceEndsAt!.getTime()).toBeGreaterThan(later(6.9).getTime());
      expect(access.graceEndsAt!.getTime()).toBeLessThan(later(7.1).getTime());
      expect((await org(id)).plan).toBe("pta_monthly");
      expect((await getSmsEntitlement(id)).allowed).toBe(true);

      expect(mails.map((m) => m.to)).toEqual([owner]);
      // No amount, no card, nothing financial in the subject.
      expect(mails[0].subject).not.toMatch(/\$|\d{2}/);
      expect(mails[0].text).not.toMatch(/4900|49\.00/);
      expect(mails[0].text).toContain("https://portal.test/settings/billing");
    });

    it("repeated and late failure notices never extend the grace or tell the owner again", async () => {
      const { id } = await makeOrg();
      await withOwner(id);
      const sub = await subscribe(id, "month");
      mails.length = 0;
      await change(sub, { status: "past_due" });
      const first = (await subRow(sub)).graceEndsAt!;
      // Stripe tries again and fails, a day apart; the same notice is sent twice.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await change(sub, { status: "past_due" });
        await deliver("invoice.payment_failed", { id: `in_${sub}`, subscription: sub, amount_due: 4900, status: "open" });
      }
      expect((await subRow(sub)).graceEndsAt!.getTime()).toBe(first.getTime());
      expect(mails).toHaveLength(1);
    });

    it("access ends the moment the seven days run out, without any job", async () => {
      const { id } = await makeOrg();
      const sub = await subscribe(id, "month");
      await change(sub, { status: "past_due" });
      expect((await resolveOrganizationAccess(id, later(6.9))).allowed).toBe(true);
      expect(await resolveOrganizationAccess(id, later(7.1))).toMatchObject({ allowed: false, reason: "SUBSCRIPTION_PAST_DUE" });
    });

    it("an event arriving after the seven days sets the plan to free, and payment restores it with nothing lost", async () => {
      const { id } = await makeOrg();
      const sub = await subscribe(id, "month");
      await change(sub, { status: "past_due" });
      // Move the grace into the past, as if eight days had gone by.
      await prisma.subscription.update({ where: { stripeSubscriptionId: sub }, data: { graceEndsAt: later(-1), paymentFailedAt: later(-8) } });
      await change(sub, { status: "past_due" });
      expect((await org(id)).plan).toBe("free");
      expect((await subRow(sub)).graceEndsAt!.getTime()).toBeLessThan(Date.now()); // not restarted
      expect((await resolveOrganizationAccess(id)).allowed).toBe(false);

      await change(sub, { status: "active" });
      expect((await org(id)).plan).toBe("pta_monthly");
      expect((await resolveOrganizationAccess(id)).allowed).toBe(true);
      expect(await subRow(sub)).toMatchObject({ graceEndsAt: null, paymentFailedAt: null });
    });

    it("a later failure after a successful payment starts a new grace, and Stripe giving up ends it", async () => {
      const { id } = await makeOrg();
      const sub = await subscribe(id, "month");
      await change(sub, { status: "past_due" });
      await change(sub, { status: "active" });
      await change(sub, { status: "past_due" });
      expect((await resolveOrganizationAccess(id)).allowed).toBe(true);
      await change(sub, { status: "unpaid" });
      expect(await resolveOrganizationAccess(id)).toMatchObject({ allowed: false, reason: "SUBSCRIPTION_INCOMPLETE" });
      expect((await org(id)).plan).toBe("free");
    });

    it("a subscription already past due before grace existed gets none, and isn't told", async () => {
      const { id } = await makeOrg();
      await withOwner(id);
      const sub = await subscribe(id, "month");
      await change(sub, { status: "past_due" });
      // As the version before this one left it: past due, no grace recorded, free plan.
      await prisma.subscription.update({ where: { stripeSubscriptionId: sub }, data: { graceEndsAt: null, paymentFailedAt: null } });
      await prisma.organization.update({ where: { id }, data: { plan: "free", seatLimit: null } });
      mails.length = 0;
      await change(sub, { status: "past_due" });
      expect(await subRow(sub)).toMatchObject({ graceEndsAt: null });
      expect((await org(id)).plan).toBe("free");
      expect((await resolveOrganizationAccess(id)).allowed).toBe(false);
      expect(mails).toHaveLength(0);
    });

    it("if the notice can't be sent, the event fails and Stripe's retry sends it, once", async () => {
      const { id } = await makeOrg();
      const owner = await withOwner(id);
      const sub = await subscribe(id, "month");
      mails.length = 0;
      mailFails.count = 1;
      stripeTruth.set(sub, { ...stripeTruth.get(sub)!, status: "past_due" });
      const body = JSON.stringify({ id: `evt_${tag}_${++seq}`, type: "customer.subscription.updated", created: now + seq, data: { object: stripeTruth.get(sub) } });
      const send = () => webhook(new Request("https://portal.test/x", { method: "POST", headers: { "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload: body, secret: SECRET }) }, body }));
      expect((await send()).status).toBe(500);
      expect(mails).toHaveLength(0);
      expect((await send()).status).toBe(200);
      expect((await send()).status).toBe(200);
      expect(mails.map((m) => m.to)).toEqual([owner]);
      expect((await resolveOrganizationAccess(id)).allowed).toBe(true);
    });

    it("a cancelled subscription has no grace", async () => {
      const { id } = await makeOrg();
      const sub = await subscribe(id, "month");
      await change(sub, { status: "past_due" });
      await change(sub, { status: "canceled" }, "customer.subscription.deleted");
      expect(await resolveOrganizationAccess(id)).toMatchObject({ allowed: false, reason: "SUBSCRIPTION_CANCELED" });
      expect(await subRow(sub)).toMatchObject({ graceEndsAt: null });
    });
  });

  it("cancelling keeps access to the end of the paid period, then ends plan and texts", async () => {
    const { id } = await makeOrg();
    const sub = await subscribe(id, "month");
    await buyTexts(id);
    await change(sub, { cancel_at_period_end: true });
    expect((await resolveOrganizationAccess(id)).allowed).toBe(true);
    await change(sub, { status: "canceled" }, "customer.subscription.deleted");
    expect(await resolveOrganizationAccess(id)).toMatchObject({ allowed: false, reason: "SUBSCRIPTION_CANCELED" });
    expect((await org(id)).plan).toBe("free");
    expect((await getSmsEntitlement(id)).allowed).toBe(false);
  });

  describe("known faults, to repair before texts are sold", () => {
    it.fails("an organization that pays by the year can buy texts", async () => {
      const { id } = await makeOrg();
      await subscribe(id, "year");
      expect((await buyTexts(id)).status).toBe(200);
    });

    it.fails("a long text uses as much of the allowance as the provider charges for", async () => {
      const { id } = await makeOrg();
      await subscribe(id, "month");
      await buyTexts(id);
      const member = await prisma.orgMember.create({
        data: { organizationId: id, firstName: "Text", lastName: "Reader", phone: "+12015550123", smsOptIn: true, smsOptInDate: new Date(), commsSmsEnabled: true },
      });
      const { sendMemberSms } = await import("@/lib/sms-service");
      await sendMemberSms({ organizationId: id, memberId: member.id, phone: member.phone!, body: "a".repeat(400) });
      // If the text wasn't sent the fixture is wrong, not the allowance:
      // returning here passes, which it.fails reports as an error.
      if (texts.length !== 1) return;
      expect((await sms(id)).smsUsedThisPeriod).toBe(3);
    });
  });
});
