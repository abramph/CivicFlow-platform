import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An organization's billing from trial to cancellation, through the real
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
const { mails, mailFails, afterMail } = vi.hoisted(() => ({
  mails: [] as { to: string; subject: string; text: string }[],
  mailFails: { count: 0 },
  // Runs once, right after the next e-mail is accepted.
  afterMail: { once: null as null | (() => Promise<unknown>) },
}));
vi.mock("@/lib/mail", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  sendEmail: async (input: { to: string; subject: string; text: string }) => {
    if (mailFails.count > 0) {
      mailFails.count -= 1;
      throw new Error("simulated: mail provider unavailable");
    }
    mails.push(input);
    const hook = afterMail.once;
    afterMail.once = null;
    if (hook) await hook();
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
    Object.assign(process.env, PRICES, { STRIPE_SECRET_KEY: "sk_test_fixture" });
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
    await prisma?.billingNotice.deleteMany({ where: { organization: { slug: { startsWith: tag } } } });
    await prisma?.auditEvent.deleteMany({ where: { resource: "billing_notice", organizationId: { in: (await prisma.organization.findMany({ where: { slug: { startsWith: tag } }, select: { id: true } })).map((o) => o.id) } } });
    await prisma?.orgRolePermissionSet.deleteMany({ where: { organization: { slug: { startsWith: tag } } } });
    await prisma?.orgMember.deleteMany({ where: { organization: { slug: { startsWith: tag } } } });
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

  describe("seven days of grace after a failed renewal, then suspension (there is no free plan)", () => {
    const DAY_MS = 86_400_000;
    const later = (days: number) => new Date(Date.now() + days * DAY_MS);
    const subRow = (id: string) => prisma.subscription.findUniqueOrThrow({ where: { stripeSubscriptionId: id } });
    const notices = async (sub: string) =>
      prisma.billingNotice.findMany({ where: { subscription: { stripeSubscriptionId: sub } }, orderBy: [{ dueAt: "asc" }, { kind: "asc" }] });
    const summary = async (sub: string) => (await notices(sub)).map((n) => `${n.kind}:${n.status}`);
    async function member(organizationId: string, role: "ORG_OWNER" | "ORG_ADMIN" | "FINANCE") {
      const user = await prisma.user.create({ data: { email: `${role.toLowerCase()}.${++seq}.${tag}@example.org`, passwordHash: "not-a-real-hash" } });
      await prisma.organizationMembership.create({ data: { organizationId, userId: user.id, role } });
      return user.email;
    }
    async function run(at: Date) {
      const { processDueBillingNotices } = await import("@/lib/billing/notices");
      return processDueBillingNotices({ now: at });
    }
    async function fail(sub: string) {
      await change(sub, { status: "past_due" });
      await deliver("invoice.payment_failed", { id: `in_${sub}`, subscription: sub, amount_due: 4900, status: "open" });
    }
    beforeEach(() => {
      mails.length = 0;
      mailFails.count = 0;
      process.env.BILLING_NOTICES_ENABLED = "true";
    });

    it("a failed renewal keeps the plan and texts for seven days and plans the four e-mails, sending none from the webhook", async () => {
      const { id } = await makeOrg();
      await member(id, "ORG_OWNER");
      const sub = await subscribe(id, "month");
      await buyTexts(id);
      await fail(sub);

      const access = await resolveOrganizationAccess(id);
      expect(access).toMatchObject({ allowed: true, subscriptionStatus: "past_due" });
      expect(access.graceEndsAt!.getTime()).toBeGreaterThan(later(6.9).getTime());
      expect(access.graceEndsAt!.getTime()).toBeLessThan(later(7.1).getTime());
      expect((await org(id)).plan).toBe("pta_monthly");
      const { getOrgPlan } = await import("@/lib/plan-gate");
      expect(await getOrgPlan(id)).toBe("pta_monthly");
      expect((await getSmsEntitlement(id)).allowed).toBe(true);

      expect(await summary(sub)).toEqual(["PAYMENT_FAILED:PENDING", "REMINDER_DAY_3:PENDING", "FINAL_REMINDER_DAY_6:PENDING", "GRACE_EXPIRED:PENDING"]);
      const rows = await notices(sub);
      expect(rows[3].dueAt.getTime()).toBe(access.graceEndsAt!.getTime());
      expect(mails).toHaveLength(0);
    });

    it("repeated and late failure notices never extend the grace or plan an e-mail twice", async () => {
      const { id } = await makeOrg();
      const sub = await subscribe(id, "month");
      await fail(sub);
      const first = (await subRow(sub)).graceEndsAt!;
      for (let attempt = 0; attempt < 3; attempt += 1) await fail(sub);
      await change(sub, { status: "unpaid" }); // Stripe stops retrying
      await change(sub, { status: "past_due" }); // a late copy of an older state
      expect((await subRow(sub)).graceEndsAt!.getTime()).toBe(first.getTime());
      expect(await notices(sub)).toHaveLength(4);
      expect(new Set((await notices(sub)).map((n) => n.graceEndsAt!.getTime()))).toEqual(new Set([first.getTime()]));
    });

    it("when the seven days run out the subscription is suspended at that moment: no plan features, no texts, nothing deleted", async () => {
      const { id } = await makeOrg();
      const sub = await subscribe(id, "month");
      await buyTexts(id);
      await prisma.orgMember.create({ data: { organizationId: id, firstName: "Kept", lastName: "Record" } });
      await fail(sub);
      expect((await resolveOrganizationAccess(id, later(6.9))).allowed).toBe(true);
      expect(await resolveOrganizationAccess(id, later(7.1))).toMatchObject({ allowed: false, reason: "SUBSCRIPTION_PAST_DUE" });

      // As if eight days had passed, with no Stripe event since.
      await prisma.subscription.update({ where: { stripeSubscriptionId: sub }, data: { graceEndsAt: later(-1), paymentFailedAt: later(-8) } });
      const { getOrgPlan, requirePlanFeature } = await import("@/lib/plan-gate");
      const { SubscriptionRequiredError } = await import("@/lib/subscription-gate");
      expect(await getOrgPlan(id)).toBe("free"); // the no-plan marker: grants nothing
      await expect(requirePlanFeature(id, "emailCampaigns")).rejects.toBeInstanceOf(SubscriptionRequiredError);
      await expect(requirePlanFeature(id, "emailCampaigns")).rejects.toThrow(/suspended/);
      expect(await getSmsEntitlement(id)).toMatchObject({ allowed: false, code: "BILLING_REQUIRED" });

      // Nothing was moved to a free plan or deleted.
      expect((await org(id)).plan).toBe("pta_monthly");
      expect((await sms(id)).smsAddOnActive).toBe(true);
      expect(await prisma.orgMember.count({ where: { organizationId: id } })).toBe(1);
    });

    it("an event after the seven days keeps the plan on record and doesn't restart grace; payment restores everything", async () => {
      const { id } = await makeOrg();
      await member(id, "ORG_OWNER");
      const sub = await subscribe(id, "month");
      await buyTexts(id);
      await fail(sub);
      await prisma.subscription.update({ where: { stripeSubscriptionId: sub }, data: { graceEndsAt: later(-1) } });
      await change(sub, { status: "past_due" });
      expect((await org(id)).plan).toBe("pta_monthly");
      expect((await subRow(sub)).graceEndsAt!.getTime()).toBeLessThan(Date.now());
      expect((await resolveOrganizationAccess(id)).allowed).toBe(false);

      await change(sub, { status: "active" });
      await deliver("invoice.paid", { id: `in_${sub}_2`, subscription: sub, amount_paid: 4900, currency: "usd" });
      expect((await org(id)).plan).toBe("pta_monthly");
      expect((await resolveOrganizationAccess(id)).allowed).toBe(true);
      expect((await getSmsEntitlement(id)).allowed).toBe(true);
      expect(await subRow(sub)).toMatchObject({ graceEndsAt: null, paymentFailedAt: null });
      expect(await summary(sub)).toEqual(expect.arrayContaining(["REMINDER_DAY_3:CANCELLED", "FINAL_REMINDER_DAY_6:CANCELLED", "GRACE_EXPIRED:CANCELLED", "PAYMENT_RECOVERED:PENDING"]));
    });

    it("Stripe giving up within the seven days doesn't cut the grace short; afterwards the reason is suspension", async () => {
      const { id } = await makeOrg();
      const sub = await subscribe(id, "month");
      await fail(sub);
      await change(sub, { status: "unpaid" });
      expect((await resolveOrganizationAccess(id)).allowed).toBe(true);
      expect(await resolveOrganizationAccess(id, later(7.1))).toMatchObject({ allowed: false, reason: "SUBSCRIPTION_PAST_DUE" });
    });

    it("a later failure after a payment is a new grace period with its own e-mails", async () => {
      const { id } = await makeOrg();
      const sub = await subscribe(id, "month");
      await fail(sub);
      await change(sub, { status: "active" });
      await fail(sub);
      const rows = await notices(sub);
      expect(rows.filter((n) => n.kind === "PAYMENT_FAILED")).toHaveLength(2);
      expect(rows.filter((n) => n.status === "PENDING" && n.kind !== "PAYMENT_RECOVERED")).toHaveLength(4);
    });

    it("a subscription already past due before grace existed gets none and no e-mails", async () => {
      const { id } = await makeOrg();
      const sub = await subscribe(id, "month");
      await change(sub, { status: "past_due" });
      // As the earlier version left it: past due, no grace recorded.
      await prisma.subscription.update({ where: { stripeSubscriptionId: sub }, data: { graceEndsAt: null, paymentFailedAt: null } });
      await prisma.billingNotice.deleteMany({ where: { subscription: { stripeSubscriptionId: sub } } });
      await change(sub, { status: "past_due" });
      expect(await subRow(sub)).toMatchObject({ graceEndsAt: null });
      expect((await resolveOrganizationAccess(id)).allowed).toBe(false);
      expect(await notices(sub)).toHaveLength(0);
    });

    it("a cancelled subscription has no grace, its waiting e-mails are closed, and its plan stays on record", async () => {
      const { id } = await makeOrg();
      const sub = await subscribe(id, "month");
      await fail(sub);
      await change(sub, { status: "canceled" }, "customer.subscription.deleted");
      expect(await resolveOrganizationAccess(id)).toMatchObject({ allowed: false, reason: "SUBSCRIPTION_CANCELED" });
      expect(await subRow(sub)).toMatchObject({ graceEndsAt: null });
      expect((await notices(sub)).every((n) => n.status === "CANCELLED")).toBe(true);
      expect((await org(id)).plan).toBe("pta_monthly");
    });

    describe("sending the e-mails", () => {
      it("sends nothing while BILLING_NOTICES_ENABLED is not true", async () => {
        const { id } = await makeOrg();
        await member(id, "ORG_OWNER");
        const sub = await subscribe(id, "month");
        await fail(sub);
        delete process.env.BILLING_NOTICES_ENABLED;
        expect(await run(later(0.01))).toMatchObject({ enabled: false, claimed: 0 });
        expect(mails).toHaveLength(0);
        expect((await notices(sub))[0].status).toBe("PENDING");
      });

      it("the first e-mail goes to owners and billing administrators only, in the approved wording, without amounts", async () => {
        const { id } = await makeOrg();
        const owner = await member(id, "ORG_OWNER");
        const plainAdmin = await member(id, "ORG_ADMIN");
        const finance = await member(id, "FINANCE");
        // An owner grants FINANCE billing management explicitly.
        await prisma.orgRolePermissionSet.create({ data: { organizationId: id, role: "FINANCE", permissions: ["billing:read", "billing:manage"] } });
        const sub = await subscribe(id, "month");
        await fail(sub);
        const result = await run(later(0.01));
        expect(result.sent).toBeGreaterThanOrEqual(1);
        const ours = mails.filter((m) => [owner, plainAdmin, finance].includes(m.to));
        expect(ours.map((m) => m.to).sort()).toEqual([owner, finance].sort());
        const mail = ours[0];
        expect(mail.subject).toBe("Action needed: Unestra subscription payment for Lifecycle Example");
        expect(mail.text).toContain("Hello Lifecycle Example Administrator,");
        expect(mail.text).toContain("we have automatically applied a seven-day grace period");
        expect(mail.text).toMatch(/Grace period ends: \w+ \d{1,2}, \d{4} at \d{1,2}:\d{2}/);
        expect(mail.text).toContain("Manage your subscription: https://portal.test/settings/billing");
        expect(mail.text).toContain("temporarily suspended");
        expect(mail.text).toContain("If you need assistance, please contact Unestra Support.");
        expect(mail.text).not.toMatch(/free plan/i);
        expect(`${mail.subject} ${mail.text}`).not.toMatch(/\$|4900|49\.00|card ending|\*\*\*\*/);
        const row = (await notices(sub))[0];
        expect(row).toMatchObject({ kind: "PAYMENT_FAILED", status: "SENT", recipientCount: 2 });
        expect(await prisma.auditEvent.count({ where: { resource: "billing_notice", resourceId: row.id, action: "billing_notice.sent" } })).toBe(1);
        // Running again sends nothing more.
        mails.length = 0;
        await run(later(0.02));
        expect(mails.filter((m) => [owner, finance].includes(m.to))).toHaveLength(0);
      });

      it("reminders go out on day 3 and day 6 while unpaid, the suspension notice after day 7, each once", async () => {
        const { id } = await makeOrg();
        const owner = await member(id, "ORG_OWNER");
        const sub = await subscribe(id, "month");
        await fail(sub);
        await run(later(0.01));
        await run(later(3.01));
        await run(later(3.02));
        await run(later(6.01));
        await run(later(7.01));
        const subjects = mails.filter((m) => m.to === owner).map((m) => m.subject.split(":")[0]);
        expect(subjects).toEqual(["Action needed", "Reminder", "Final reminder", "Unestra subscription access suspended for Lifecycle Example"]);
        expect(await summary(sub)).toEqual(["PAYMENT_FAILED:SENT", "REMINDER_DAY_3:SENT", "FINAL_REMINDER_DAY_6:SENT", "GRACE_EXPIRED:SENT"]);
      });

      it("a payment cancels the reminders, and the confirmation goes only to an organization that was told of the failure", async () => {
        const { id } = await makeOrg();
        const owner = await member(id, "ORG_OWNER");
        const sub = await subscribe(id, "month");
        await fail(sub);
        await run(later(0.01));
        await change(sub, { status: "active" });
        await run(later(0.02));
        await run(later(3.01));
        await run(later(6.01));
        await run(later(7.01));
        const subjects = mails.filter((m) => m.to === owner).map((m) => m.subject);
        expect(subjects).toHaveLength(2);
        expect(subjects[1]).toBe("Unestra subscription payment received for Lifecycle Example");

        // Paid again before anyone was told: no "payment received" e-mail.
        const other = await makeOrg();
        const owner2 = await member(other.id, "ORG_OWNER");
        const sub2 = await subscribe(other.id, "month");
        await fail(sub2);
        await change(sub2, { status: "active" });
        await run(later(0.01));
        expect(mails.filter((m) => m.to === owner2)).toHaveLength(0);
        expect(await summary(sub2)).toEqual(expect.arrayContaining(["PAYMENT_FAILED:CANCELLED", "PAYMENT_RECOVERED:SKIPPED"]));
      });

      it("before sending, Stripe is asked again: paid at Stripe means no reminder, even if our event hasn't arrived", async () => {
        const { id } = await makeOrg();
        const owner = await member(id, "ORG_OWNER");
        const sub = await subscribe(id, "month");
        await fail(sub);
        await run(later(0.01));
        stripeTruth.set(sub, { ...stripeTruth.get(sub)!, status: "active" }); // no event delivered
        await run(later(3.01));
        expect(mails.filter((m) => m.to === owner)).toHaveLength(1);
        expect((await notices(sub)).find((n) => n.kind === "REMINDER_DAY_3")).toMatchObject({ status: "SKIPPED", closedReason: "stripe_status_active" });
      });

      it("our records out of step with Stripe postpone the e-mail rather than guess", async () => {
        const { id } = await makeOrg();
        await member(id, "ORG_OWNER");
        const sub = await subscribe(id, "month");
        await fail(sub);
        // Our copy says paid (an event processed out of order), Stripe still says unpaid.
        await prisma.subscription.update({ where: { stripeSubscriptionId: sub }, data: { status: "active" } });
        const result = await run(later(0.01));
        expect(result.postponed).toBeGreaterThanOrEqual(1);
        expect((await notices(sub))[0]).toMatchObject({ status: "PENDING", lastError: "records_differ_from_stripe" });
      });

      it("a mail failure never affects the payment, and the retry e-mails only those not yet reached", async () => {
        const { id } = await makeOrg();
        const owner = await member(id, "ORG_OWNER");
        const owner2 = await member(id, "ORG_OWNER");
        const sub = await subscribe(id, "month");
        mailFails.count = 99;
        await fail(sub); // the webhook succeeds: nothing is sent there
        expect((await resolveOrganizationAccess(id)).allowed).toBe(true);
        mailFails.count = 0;
        // The first recipient succeeds, the second fails.
        const { sendEmail } = await import("@/lib/mail");
        void sendEmail;
        let calls = 0;
        const original = mails.push.bind(mails);
        mails.push = (...items) => {
          calls += 1;
          if (calls === 2) {
            mails.push = original;
            throw new Error("simulated: mail provider unavailable");
          }
          return original(...items);
        };
        const first = await run(later(0.01));
        expect(first.postponed).toBeGreaterThanOrEqual(1);
        const row = (await notices(sub))[0];
        expect(row.status).toBe("PENDING");
        expect(row.deliveredTo).toHaveLength(1);
        await run(later(0.2)); // after the back-off
        const got = mails.filter((m) => [owner, owner2].includes(m.to)).map((m) => m.to).sort();
        expect(got).toEqual([owner, owner2].sort());
        expect((await notices(sub))[0]).toMatchObject({ status: "SENT", recipientCount: 2 });
      });

      it("a payment received while the e-mail is going out stops the remaining copies, and that is audited", async () => {
        const { id } = await makeOrg();
        const owner = await member(id, "ORG_OWNER");
        const owner2 = await member(id, "ORG_OWNER");
        const sub = await subscribe(id, "month");
        await fail(sub);
        const row = (await notices(sub))[0];
        // The moment the first copy goes out, the payment's sync cancels the
        // waiting notices (as closePendingNotices does on recovery).
        afterMail.once = () =>
          prisma.billingNotice.updateMany({ where: { subscriptionId: row.subscriptionId, status: "PENDING" }, data: { status: "CANCELLED", closedReason: "payment_recovered" } });
        await run(later(0.01));
        const got = mails.filter((m) => [owner, owner2].includes(m.to));
        expect(got).toHaveLength(1);
        const after = await prisma.billingNotice.findUniqueOrThrow({ where: { id: row.id } });
        expect(after.status).toBe("CANCELLED");
        expect(after.deliveredTo).toHaveLength(1);
        expect(await prisma.auditEvent.count({ where: { action: "billing_notice.stopped_part_way", resourceId: row.id } })).toBe(1);
      });

      it("an e-mail more than a day late is skipped, not sent", async () => {
        const { id } = await makeOrg();
        const owner = await member(id, "ORG_OWNER");
        const sub = await subscribe(id, "month");
        await fail(sub);
        await run(later(2));
        expect(mails.filter((m) => m.to === owner)).toHaveLength(0);
        expect((await notices(sub))[0]).toMatchObject({ status: "SKIPPED", closedReason: "too_late" });
      });

      it("two runs at once send each e-mail once, and each organization's e-mails go only to its own people", async () => {
        const a = await makeOrg();
        const b = await makeOrg();
        const ownerA = await member(a.id, "ORG_OWNER");
        const ownerB = await member(b.id, "ORG_OWNER");
        const subA = await subscribe(a.id, "month");
        const subB = await subscribe(b.id, "month");
        await fail(subA);
        await fail(subB);
        await Promise.all([run(later(0.01)), run(later(0.01)), run(later(0.01))]);
        expect(mails.filter((m) => m.to === ownerA)).toHaveLength(1);
        expect(mails.filter((m) => m.to === ownerB)).toHaveLength(1);
        const [rowA] = await notices(subA);
        const [rowB] = await notices(subB);
        expect(rowA.organizationId).toBe(a.id);
        expect(rowB.organizationId).toBe(b.id);
      });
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
    // The plan stays on record; it grants nothing once the subscription has ended.
    expect((await org(id)).plan).toBe("pta_monthly");
    const { getOrgPlan } = await import("@/lib/plan-gate");
    expect(await getOrgPlan(id)).toBe("free");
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
