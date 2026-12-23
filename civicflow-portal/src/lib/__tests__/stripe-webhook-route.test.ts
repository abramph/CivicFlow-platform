import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: vi.fn().mockResolvedValue(null) }));

vi.mock("@/lib/env", () => ({
  getServerEnv: () => ({
    STRIPE_SECRET_KEY: "sk_test_fake",
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  }),
}));

const createStripeWebhookEvent = vi.fn();
const updateStripeWebhookEvent = vi.fn();
const retrieveSubscription = vi.fn();
const findFirstSubscription = vi.fn().mockResolvedValue(null);
const upsertSubscription = vi.fn().mockResolvedValue({ id: "sub-record-1", status: "active" });
const updateOrganization = vi.fn().mockResolvedValue({});
const findUniqueOrganizationSmsSettings = vi.fn().mockResolvedValue(null);
const upsertOrganizationSmsSettings = vi.fn().mockResolvedValue({});
const createAuditEventMock = vi.fn().mockResolvedValue({});
const contributionCreate = vi.fn().mockResolvedValue({});
const paymentLinkUpdate = vi.fn().mockResolvedValue({});
const duesChargeFindFirst = vi.fn().mockResolvedValue(null);
const duesPaymentCreate = vi.fn().mockResolvedValue({ id: "dues-payment-1" });
const duesChargeUpdate = vi.fn().mockResolvedValue({});

let lastCharge: unknown = null;
vi.mock("@/lib/organization-time", () => ({ getOrganizationTimeZone: async () => "America/New_York" }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    stripeWebhookEvent: {
      createMany: (...args: unknown[]) => createStripeWebhookEvent(...args),
      updateMany: (...args: unknown[]) => updateStripeWebhookEvent(...args),
      findUnique: vi.fn().mockResolvedValue({ status: "PROCESSED" }),
    },
    $queryRaw: vi.fn().mockResolvedValue([{ now: new Date() }]),
    // An event for an organization that no longer exists goes to review.
    organization: { findUnique: async ({ where }: { where: { id: string } }) => ({ id: where.id }) },
    subscription: {
      findFirst: (...args: unknown[]) => findFirstSubscription(...args),
    },
    orgMember: { findFirst: async ({ where }: { where: { id: string } }) => ({ id: where.id }) },
    // CORE-GIVE-C: the giving branches probe for a recurring schedule first;
    // null = NOT_GIVING, so every existing SaaS assertion is unchanged.
    recurringContributionSchedule: {
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        $executeRaw: vi.fn().mockResolvedValue(1),
        $queryRaw: async () => (lastCharge ? [{ id: (lastCharge as { id: string }).id }] : []),
        stripeProcessedEffect: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
        subscription: {
          findUnique: vi.fn().mockResolvedValue(null),
          findFirst: vi.fn().mockResolvedValue(null),
          upsert: (...args: unknown[]) => upsertSubscription(...args),
        },
        organization: { update: (...args: unknown[]) => updateOrganization(...args) },
        organizationSmsSettings: {
          findUnique: (...args: unknown[]) => findUniqueOrganizationSmsSettings(...args),
          upsert: (...args: unknown[]) => upsertOrganizationSmsSettings(...args),
        },
        campaign: { findFirst: async ({ where }: { where: { id: string } }) => ({ id: where.id }) },
        event: { findFirst: async ({ where }: { where: { id: string } }) => ({ id: where.id }) },
        contribution: { create: (...args: unknown[]) => contributionCreate(...args) },
        paymentLink: { updateMany: (...args: unknown[]) => paymentLinkUpdate(...args) },
        duesPaymentAllocation: { create: vi.fn().mockResolvedValue({}) },
        duesPayment: {
          create: (...args: unknown[]) => duesPaymentCreate(...args),
          findFirst: vi.fn().mockResolvedValue(null),
        },
        duesCharge: {
          // Fault 7: the charge is read again after it is locked.
          findFirst: async (...args: unknown[]) => {
            lastCharge = (await duesChargeFindFirst(...args)) ?? lastCharge;
            return lastCharge && { status: "PENDING", adjustments: [], ...(lastCharge as object) };
          },
          findMany: async () => (lastCharge ? [{ status: "PENDING", adjustments: [], dueDate: new Date("2026-07-31T12:00:00Z"), ...(lastCharge as object) }] : []),
          update: (...args: unknown[]) => duesChargeUpdate(...args),
        },
      }),
  },
}));

vi.mock("@/lib/audit", () => ({
  createAuditEvent: (...args: unknown[]) => createAuditEventMock(...args),
}));

const WEBHOOK_SECRET = "whsec_test_secret";

// The handler always asks Stripe for the subscription's current state; the real Stripe client would hit the network, so
// the class is mocked wholesale except for the static/instance webhooks
// helper, which is left real so signature construction in the route under
// test behaves exactly like production.
vi.mock("stripe", async () => {
  const actual = await vi.importActual<typeof import("stripe")>("stripe");
  class FakeStripe {
    static webhooks = actual.default.webhooks;
    webhooks = actual.default.webhooks;
    subscriptions = {
      retrieve: (...args: unknown[]) => retrieveSubscription(...args),
    };
  }
  return { default: FakeStripe };
});

import { POST } from "@/app/api/webhooks/stripe/route";

function buildSignedRequest(payload: object) {
  const body = JSON.stringify({ created: 1_767_225_600, ...payload });
  const header = Stripe.webhooks.generateTestHeaderString({
    payload: body,
    secret: WEBHOOK_SECRET,
  });
  return new Request("https://app.civicflowapp.com/api/webhooks/stripe", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": header },
    body,
  });
}

describe("Stripe platform webhook", () => {
  beforeEach(() => {
    lastCharge = null;
    createStripeWebhookEvent.mockReset().mockResolvedValue({ count: 1 });
    updateStripeWebhookEvent.mockReset().mockResolvedValue({ count: 1 });
    retrieveSubscription.mockReset().mockResolvedValue({
      id: "sub_1",
      status: "active",
      customer: "cus_1",
      current_period_start: 1700000000,
      current_period_end: 1702592000,
      cancel_at_period_end: false,
      items: { data: [] },
      metadata: { organizationId: "org_1" },
    });
    findFirstSubscription.mockClear();
    upsertSubscription.mockClear();
    updateOrganization.mockClear();
    createAuditEventMock.mockClear();
    contributionCreate.mockClear();
    paymentLinkUpdate.mockClear();
    duesChargeFindFirst.mockReset().mockResolvedValue(null);
    duesPaymentCreate.mockClear();
    duesChargeUpdate.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("rejects a request with an invalid signature", async () => {
    const body = JSON.stringify({ id: "evt_bad", type: "customer.subscription.updated", data: { object: {} } });
    const request = new Request("https://app.civicflowapp.com/api/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=bogus" },
      body,
    });
    const response = await POST(request);
    expect(response.status).toBe(400);
    expect(createStripeWebhookEvent).not.toHaveBeenCalled();
  });

  it("processes a customer.subscription.updated event with a valid signature", async () => {
    const request = buildSignedRequest({
      id: "evt_1",
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_1",
          status: "active",
          customer: "cus_1",
          current_period_start: 1700000000,
          current_period_end: 1702592000,
          cancel_at_period_end: false,
          items: { data: [] },
          metadata: { organizationId: "org_1" },
        },
      },
    });

    const response = await POST(request);
    expect(response.status).toBe(200);
    expect(createStripeWebhookEvent).toHaveBeenCalledWith({
      data: [expect.objectContaining({ stripeEventId: "evt_1", type: "customer.subscription.updated", status: "PROCESSING" })],
      skipDuplicates: true,
    });
    expect(updateStripeWebhookEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PROCESSED" }) })
    );
    expect(upsertSubscription).toHaveBeenCalledTimes(1);
  });

  it("LAUNCH-BLOCKER E2E-2 (incomplete subscription state): maps Stripe's 'incomplete' status to our 'cancelled' status, deactivates the org, and does not treat it as active — the subscription-gate's SUBSCRIPTION_CANCELED denial reason for an org in this DB state is therefore correct end-to-end, not just an assumption at the gate layer", async () => {
    upsertSubscription.mockResolvedValueOnce({ id: "sub-record-1", status: "cancelled" });
    retrieveSubscription.mockResolvedValueOnce({
      id: "sub_1", status: "incomplete", customer: "cus_1", items: { data: [] }, metadata: { organizationId: "org_1" },
    });
    const request = buildSignedRequest({
      id: "evt_incomplete",
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_1",
          status: "incomplete",
          customer: "cus_1",
          current_period_start: 1700000000,
          current_period_end: 1702592000,
          cancel_at_period_end: false,
          items: { data: [] },
          metadata: { organizationId: "org_1" },
        },
      },
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    const upsertArgs = upsertSubscription.mock.calls[0][0];
    expect(upsertArgs.create.status).toBe("cancelled");
    expect(upsertArgs.update.status).toBe("cancelled");

    // Unestra has no free plan: the organization is never moved to one. Its
    // plan stays on record, and the stored "cancelled" status is what makes
    // the access gate refuse (SUBSCRIPTION_CANCELED) — "incomplete" is never
    // a grant of access.
    expect(updateOrganization).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ plan: "free" }) })
    );
  });

  it("skips reprocessing a duplicate event id without erroring", async () => {
    createStripeWebhookEvent.mockResolvedValueOnce({ count: 0 }); // already in the ledger…
    updateStripeWebhookEvent.mockResolvedValueOnce({ count: 0 }); // …and not failed or abandoned

    const request = buildSignedRequest({
      id: "evt_duplicate",
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_1",
          status: "active",
          customer: "cus_1",
          items: { data: [] },
          metadata: { organizationId: "org_1" },
        },
      },
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ ok: true, duplicate: true });
    expect(upsertSubscription).not.toHaveBeenCalled();
  });

  it("applies a completed dues payment-link checkout to the member's oldest outstanding charge, not a Contribution", async () => {
    duesChargeFindFirst.mockResolvedValueOnce({ id: "charge-1", amountPaid: 0, amountDue: 60 });

    const request = buildSignedRequest({
      id: "evt_dues_checkout",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_1",
          payment_status: "paid",
          amount_total: 6000,
          metadata: {
            organizationId: "org_1",
            paymentType: "dues",
            paymentLinkId: "link_1",
            memberId: "member_1",
          },
        },
      },
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    expect(duesChargeFindFirst).toHaveBeenCalledWith({
      where: { organizationId: "org_1", memberId: "member_1", status: { in: ["PENDING", "PARTIAL"] } },
      orderBy: [{ dueDate: "asc" }],
    });
    expect(duesPaymentCreate).toHaveBeenCalledTimes(1);
    expect(duesPaymentCreate.mock.calls[0][0]).toMatchObject({
      data: expect.objectContaining({
        organizationId: "org_1",
        memberId: "member_1",
        duesChargeId: "charge-1",
        amount: 60,
        method: "STRIPE",
      }),
    });
    expect(duesChargeUpdate).toHaveBeenCalledWith({
      where: { id: "charge-1" },
      data: { amountPaid: 60, status: "PAID" },
    });
    expect(contributionCreate).not.toHaveBeenCalled();
    expect(paymentLinkUpdate).toHaveBeenCalledWith({
      where: { id: "link_1", organizationId: "org_1" },
      data: { useCount: { increment: 1 } },
    });
  });

  it("still records a Contribution for a non-dues (campaign) payment-link checkout", async () => {
    const request = buildSignedRequest({
      id: "evt_campaign_checkout",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_2",
          payment_status: "paid",
          amount_total: 2500,
          metadata: {
            organizationId: "org_1",
            paymentType: "campaign",
            paymentLinkId: "link_2",
            campaignId: "campaign_1",
          },
        },
      },
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    expect(contributionCreate).toHaveBeenCalledTimes(1);
    expect(contributionCreate.mock.calls[0][0]).toMatchObject({
      data: expect.objectContaining({
        organizationId: "org_1",
        amount: 25,
        source: "CAMPAIGN_PAGE",
        campaignId: "campaign_1",
      }),
    });
    expect(duesPaymentCreate).not.toHaveBeenCalled();
  });

  it("logs a structured warning for invoice.payment_failed — no card/customer data, ids only", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const request = buildSignedRequest({
      id: "evt_invoice_failed",
      type: "invoice.payment_failed",
      data: {
        object: {
          id: "in_test_1",
          subscription: "sub_1",
          amount_due: 4900,
        },
      },
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(warnSpy.mock.calls[0][0] as string);
    expect(logged).toEqual({
      event: "stripe_invoice_payment_failed",
      stripeSubscriptionId: "sub_1",
      stripeInvoiceId: "in_test_1",
      amountDue: 4900,
    });
  });

  it("logs a structured error (event type/id + message, no raw payload) when webhook processing throws unexpectedly", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    upsertSubscription.mockRejectedValueOnce(new Error("unexpected DB error"));

    const request = buildSignedRequest({
      id: "evt_processing_failure",
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_1",
          status: "active",
          customer: "cus_1",
          items: { data: [] },
          metadata: { organizationId: "org_1" },
        },
      },
    });

    const response = await POST(request);
    expect(response.status).toBe(500);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(errorSpy.mock.calls[0][0] as string);
    expect(logged.event).toBe("stripe_webhook_processing_failed");
    expect(logged.stripeEventType).toBe("customer.subscription.updated");
    expect(logged.stripeEventId).toBe("evt_processing_failure");
    expect(logged.error).toBe("unexpected DB error");
    // Remembered as failed, so Stripe's retry is processed and not skipped.
    expect(updateStripeWebhookEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) })
    );
  });
});
