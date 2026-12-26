import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stage 1 — Stripe webhook reliability, through the real route, with real
 * signature verification and a real database. Stripe itself is replaced by a
 * small in-memory stand-in holding "what Stripe currently says", so no
 * network call and no Stripe account (test or live) is involved.
 * Same database rules as stage1-communication-faults.integration.test.ts.
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";
const SECRET = "whsec_stage1_fixture";

const stripeTruth = new Map<string, Record<string, unknown>>();
let retrieveFails = 0;
vi.mock("stripe", async () => {
  const actual = await vi.importActual<typeof import("stripe")>("stripe");
  class FakeStripe {
    static webhooks = actual.default.webhooks;
    static errors = actual.default.errors;
    webhooks = actual.default.webhooks;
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
  getServerEnv: () => ({ STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: SECRET }),
}));

describe.skipIf(!RUN)("stage 1 Stripe webhook faults — real database", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  let POST: (request: Request) => Promise<Response>;
  const tag = `s1s${Date.now().toString(36)}`;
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
  const event = (type: string, object: unknown, id = `evt_${tag}_${++seq}`) => ({ id, type, created: PERIOD + seq, data: { object } });
  async function deliver(payload: object) {
    const body = JSON.stringify(payload);
    const header = Stripe.webhooks.generateTestHeaderString({ payload: body, secret: SECRET });
    return POST(new Request("https://portal.test/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": header }, body }));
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
  });
  beforeEach(() => {
    stripeTruth.clear();
    retrieveFails = 0;
  });
  afterAll(async () => {
    await prisma?.stripeWebhookEvent.deleteMany({ where: { stripeEventId: { startsWith: `evt_${tag}` } } });
    await prisma?.organization.deleteMany({ where: { slug: { startsWith: tag } } });
    await prisma?.$disconnect();
  });

  it("processes an event on Stripe's retry after the first attempt failed", async () => {
    const org = await makeOrg();
    const id = `sub_${tag}_a`;
    stripeTruth.set(id, sub(id, org.id));
    const payload = event("checkout.session.completed", {
      id: `cs_${tag}_a`, mode: "subscription", subscription: id, payment_status: "paid", metadata: { organizationId: org.id },
    });
    retrieveFails = 1;
    expect((await deliver(payload)).status).toBe(500);
    expect((await deliver(payload)).status).toBe(200);
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: org.id } })).plan).toBe("pta_monthly");
  });

  it("handles ten simultaneous copies of one event once", async () => {
    const org = await makeOrg();
    const member = await prisma.orgMember.create({ data: { organizationId: org.id, firstName: "Dues", lastName: "Payer" } });
    const link = await prisma.paymentLink.create({ data: { organizationId: org.id, slug: `${tag}-l${seq}`, title: "Dues" } });
    const payload = event("checkout.session.completed", {
      id: `cs_${tag}_dup`, mode: "payment", payment_status: "paid", amount_total: 2500,
      metadata: { organizationId: org.id, paymentLinkId: link.id, paymentType: "dues", memberId: member.id },
    });
    await Promise.all(Array.from({ length: 10 }, () => deliver(payload)));
    expect(await prisma.duesPayment.count({ where: { memberId: member.id } })).toBe(1);
  });

  it("records a dues payment exactly once when a later step fails and Stripe retries", async () => {
    const org = await makeOrg();
    const member = await prisma.orgMember.create({ data: { organizationId: org.id, firstName: "Dues", lastName: "Payer" } });
    const linkId = `link_${tag}_late`;
    // The step after recording, counting the link's use, fails the first time:
    // the counter is at the column's maximum.
    await prisma.paymentLink.create({ data: { id: linkId, organizationId: org.id, slug: linkId, title: "Dues", useCount: 2_147_483_647 } });
    const payload = event("checkout.session.completed", {
      id: `cs_${tag}_late`, mode: "payment", payment_status: "paid", amount_total: 4000,
      metadata: { organizationId: org.id, paymentLinkId: linkId, paymentType: "dues", memberId: member.id },
    });
    expect((await deliver(payload)).status).toBe(500);
    await prisma.paymentLink.update({ where: { id: linkId }, data: { useCount: 0 } });
    expect((await deliver(payload)).status).toBe(200);
    expect((await deliver(payload)).status).toBe(200);
    expect(await prisma.duesPayment.count({ where: { memberId: member.id } })).toBe(1);
    expect((await prisma.paymentLink.findUniqueOrThrow({ where: { id: linkId } })).useCount).toBe(1);
  });

  it("an older update arriving late does not undo a cancellation", async () => {
    const org = await makeOrg();
    const id = `sub_${tag}_order`;
    stripeTruth.set(id, sub(id, org.id));
    await deliver(event("customer.subscription.created", sub(id, org.id)));
    const canceled = sub(id, org.id, { status: "canceled" });
    stripeTruth.set(id, canceled);
    await deliver(event("customer.subscription.deleted", canceled));
    await deliver(event("customer.subscription.updated", sub(id, org.id)));
    expect((await prisma.subscription.findUniqueOrThrow({ where: { stripeSubscriptionId: id } })).status).toBe("cancelled");
    // No free plan: access ends through the cancelled status; the plan stays on record.
    const { resolveOrganizationAccess } = await import("@/lib/subscription-gate");
    expect(await resolveOrganizationAccess(org.id)).toMatchObject({ allowed: false, reason: "SUBSCRIPTION_CANCELED" });
  });

  it("the end of an old subscription does not take away a newer one's plan", async () => {
    const org = await makeOrg();
    const [oldId, newId] = [`sub_${tag}_old`, `sub_${tag}_new`];
    stripeTruth.set(oldId, sub(oldId, org.id));
    stripeTruth.set(newId, sub(newId, org.id));
    await deliver(event("customer.subscription.created", sub(oldId, org.id)));
    await deliver(event("customer.subscription.created", sub(newId, org.id)));
    const ended = sub(oldId, org.id, { status: "canceled" });
    stripeTruth.set(oldId, ended);
    await deliver(event("customer.subscription.deleted", ended));
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: org.id } })).plan).toBe("pta_monthly");
  });

  it("a late 'payment failed' does not mark a paid subscription past due", async () => {
    const org = await makeOrg();
    const id = `sub_${tag}_late`;
    stripeTruth.set(id, sub(id, org.id));
    await deliver(event("customer.subscription.created", sub(id, org.id)));
    await deliver(event("invoice.paid", { id: `in_${tag}_1`, subscription: id, amount_paid: 1000, currency: "usd" }));
    await deliver(event("invoice.payment_failed", { id: `in_${tag}_1`, subscription: id, amount_due: 1000, status: "paid" }));
    expect((await prisma.subscription.findUniqueOrThrow({ where: { stripeSubscriptionId: id } })).status).toBe("active");
  });

  it("the text add-on follows Stripe: on when bought, off when removed, off on cancellation", async () => {
    const org = await makeOrg();
    const id = `sub_${tag}_sms`;
    const plan = { id: "si_plan", quantity: 1, price: { id: "price_stage1_pta" } };
    const addOn = { id: "si_sms", quantity: 1, price: { id: "price_stage1_sms" } };
    const state = async () => (await prisma.organizationSmsSettings.findUniqueOrThrow({ where: { organizationId: org.id } })).smsAddOnActive;
    const set = async (type: string, over: Record<string, unknown>) => {
      const next = sub(id, org.id, over);
      stripeTruth.set(id, next);
      await deliver(event(type, next));
    };
    // The add-on listed first must not be mistaken for the plan.
    await set("customer.subscription.created", { items: { data: [addOn, plan] } });
    expect(await state()).toBe(true);
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: org.id } })).plan).toBe("pta_monthly");
    await set("customer.subscription.updated", { items: { data: [plan] } });
    expect(await state()).toBe(false);
    await set("customer.subscription.updated", { items: { data: [plan, addOn] } });
    await set("customer.subscription.deleted", { status: "canceled", items: { data: [plan, addOn] } });
    expect(await state()).toBe(false);
  });

  it("refuses a forged signature and records nothing", async () => {
    const id = `evt_${tag}_forged`;
    const response = await POST(
      new Request("https://portal.test/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": "t=1,v1=00" },
        body: JSON.stringify({ id, type: "customer.subscription.deleted", data: { object: {} } }),
      })
    );
    expect(response.status).toBe(400);
    expect(await prisma.stripeWebhookEvent.count({ where: { stripeEventId: id } })).toBe(0);
  });
});
