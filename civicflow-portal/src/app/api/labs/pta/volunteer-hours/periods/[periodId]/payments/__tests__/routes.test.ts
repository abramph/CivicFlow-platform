import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The officer settlement routes and the refund route: who may call them,
 * which organization they act on, and what they accept. The settling itself
 * is tested against a real database in volunteer-payment-safety.
 */
const guard = vi.fn();
vi.mock("@/lib/labs/pta/volunteer-hours/guard", () => ({ requireVolunteerHoursAuditAccess: (...a: unknown[]) => guard(...a) }));
const settlePayment = vi.fn();
const settleRefund = vi.fn();
const decidePaymentResolution = vi.fn();
vi.mock("@/lib/labs/pta/volunteer-hours/payment-recovery", () => ({
  settlePayment: (...a: unknown[]) => settlePayment(...a),
  settleRefund: (...a: unknown[]) => settleRefund(...a),
  decidePaymentResolution: (...a: unknown[]) => decidePaymentResolution(...a),
}));
const refundPurchasedHours = vi.fn();
vi.mock("@/lib/labs/pta/volunteer-hours/corrections", () => ({ refundPurchasedHours: (...a: unknown[]) => refundPurchasedHours(...a) }));
const rateLimit = vi.fn();
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: (...a: unknown[]) => rateLimit(...a) }));

const session = { userId: "officer-1", userEmail: "officer@example.test" };
const post = (body: unknown) =>
  new Request("https://x.test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const params = { params: Promise.resolve({ periodId: "period-1", purchaseId: "purchase-1", resolutionId: "resolution-1" }) };
const settleBody = { kind: "purchase", id: "purchase-1", outcome: "NOT_PAID", evidence: "Checked the Stripe dashboard" };
const settleRefundBody = { purchaseId: "purchase-1", outcome: "SENT", evidence: "Checked the Stripe dashboard", stripeRefundId: "re_12345678" };
const refundBody = { refundMinutes: 60, refundAmountCents: 1500, refundedSoFarCents: 0, reason: "Family moved away" };
const decideBody = { decision: "APPROVE" };

const routes = [
  { name: "payments/settle", load: () => import("../settle/route"), body: settleBody, work: settlePayment },
  { name: "payments/settle-refund", load: () => import("../settle-refund/route"), body: settleRefundBody, work: settleRefund },
  { name: "purchases/[purchaseId]/refund", load: () => import("../../purchases/[purchaseId]/refund/route"), body: refundBody, work: refundPurchasedHours },
  { name: "payments/resolutions/[resolutionId]", load: () => import("../resolutions/[resolutionId]/route"), body: decideBody, work: decidePaymentResolution },
];

beforeEach(() => {
  vi.clearAllMocks();
  guard.mockResolvedValue({ organizationId: "org-1", session });
  rateLimit.mockResolvedValue(null);
  settlePayment.mockResolvedValue({ settledBy: "stripe", result: "PAID" });
  settleRefund.mockResolvedValue({ settledBy: "stripe", outcome: "SENT", minutes: 60, cents: 1500 });
  refundPurchasedHours.mockResolvedValue({ refundedMinutes: 60, refundedAmountCents: 1500, deficitWarning: false });
  decidePaymentResolution.mockResolvedValue({ status: "REJECTED" });
});

describe.each(routes)("POST $name", ({ load, body, work }) => {
  const call = async (b: unknown = body) => (await load()).POST(post(b), params);

  it("needs the refund permission, checked on the server", async () => {
    await call();
    expect(guard).toHaveBeenCalledWith("pta:volunteer-payments:refund");
  });

  it("changes nothing for someone without it", async () => {
    const { ForbiddenError } = await import("@/lib/auth-guards");
    guard.mockRejectedValue(new ForbiddenError());
    const res = await call();
    expect(res.status).toBe(403);
    expect(work).not.toHaveBeenCalled();
  });

  it("changes nothing when signed out", async () => {
    const { UnauthenticatedError } = await import("@/lib/auth-guards");
    guard.mockRejectedValue(new UnauthenticatedError());
    expect((await call()).status).toBe(401);
    expect(work).not.toHaveBeenCalled();
  });

  it("acts on the officer's own organization, whatever the request says", async () => {
    await call({ ...body, organizationId: "org-2" });
    expect(work.mock.calls[0][0]).toBe("org-1");
    expect(JSON.stringify(work.mock.calls[0])).not.toContain("org-2");
    expect(work.mock.calls[0].at(-1)).toEqual(session);
  });

  it("refuses a body that isn't JSON", async () => {
    const res = await (await load()).POST(new Request("https://x.test", { method: "POST", body: "{" }), params);
    expect(res.status).toBe(400);
    expect(work).not.toHaveBeenCalled();
  });
});

describe.each(routes)("POST $name rate limit", ({ load, body, work }) => {
  it("stops before checking anything when the limit is reached", async () => {
    rateLimit.mockResolvedValue(Response.json({ ok: false }, { status: 429 }));
    const res = await (await load()).POST(post(body), params);
    expect(res.status).toBe(429);
    expect(guard).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
  });
});

describe("what the routes accept", () => {
  const status = async (load: () => Promise<{ POST: (r: Request, p: typeof params) => Promise<Response> }>, b: unknown) => (await (await load()).POST(post(b), params)).status;

  it("settle: only the two answers, the two kinds, and a real explanation", async () => {
    const load = routes[0].load;
    for (const bad of [
      { ...settleBody, outcome: "SUCCEEDED" },
      { ...settleBody, outcome: "REFUNDED" },
      { ...settleBody, kind: "contribution" },
      { ...settleBody, evidence: "ok" },
      { ...settleBody, evidence: undefined },
      { ...settleBody, id: "" },
      { ...settleBody, id: "x".repeat(101) },
      { ...settleBody, stripePaymentId: "x".repeat(101) },
    ]) {
      expect(await status(load, bad), JSON.stringify(bad)).toBe(400);
    }
    expect(settlePayment).not.toHaveBeenCalled();
  });

  it("settle: never passes an amount from the request", async () => {
    await (await routes[0].load()).POST(post({ ...settleBody, outcome: "PAID", stripePaymentId: "pi_12345678", totalCents: 1 }), params);
    expect(Object.keys(settlePayment.mock.calls[0][1]).sort()).toEqual(["evidence", "id", "kind", "outcome", "stripePaymentId"]);
  });

  it("decide: only the three decisions, on the answer in the address, as the signed-in officer", async () => {
    const load = routes[3].load;
    for (const bad of [{ decision: "FORCE" }, { decision: "approve" }, {}, { decision: "APPROVE", notes: "x".repeat(2001) }]) {
      expect(await status(load, bad), JSON.stringify(bad)).toBe(400);
    }
    expect(decidePaymentResolution).not.toHaveBeenCalled();
    await (await load()).POST(post({ decision: "REJECT", notes: "Wrong amount", approvedBy: "someone-else" }), params);
    expect(decidePaymentResolution).toHaveBeenCalledWith("org-1", "resolution-1", "REJECT", "Wrong amount", session);
  });

  it("a settle refused while a bank payment is processing is a 409, not a success", async () => {
    const { PtaError } = await import("@/lib/labs/pta/errors");
    settlePayment.mockRejectedValue(new PtaError("PTA_VOLUNTEER_CHECKOUT_IN_PROGRESS", "A bank payment for this is still processing."));
    const res = await (await routes[0].load()).POST(post({ ...settleBody, outcome: "PAID", stripePaymentId: "pi_12345678" }), params);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: expect.stringMatching(/still processing/) });
  });

  it("a self-approval refused by the settling code is a 403", async () => {
    const { PtaError } = await import("@/lib/labs/pta/errors");
    decidePaymentResolution.mockRejectedValue(new PtaError("PTA_SELF_APPROVAL_FORBIDDEN", "You gave this answer"));
    expect((await (await routes[3].load()).POST(post(decideBody), params)).status).toBe(403);
  });

  it("settle-refund: whole, positive amounts only", async () => {
    const load = routes[1].load;
    for (const bad of [
      { ...settleRefundBody, outcome: "PAID" },
      { ...settleRefundBody, refundAmountCents: 0 },
      { ...settleRefundBody, refundAmountCents: -500 },
      { ...settleRefundBody, refundAmountCents: 12.5 },
      { ...settleRefundBody, refundAmountCents: 10_000_001 },
      { ...settleRefundBody, refundMinutes: 0 },
      { ...settleRefundBody, refundMinutes: "60" },
      { ...settleRefundBody, evidence: "short" },
    ]) {
      expect(await status(load, bad), JSON.stringify(bad)).toBe(400);
    }
    expect(settleRefund).not.toHaveBeenCalled();
  });

  it("refund: whole, positive amounts, what the officer saw so far, and a reason", async () => {
    const load = routes[2].load;
    for (const bad of [
      { ...refundBody, refundAmountCents: 0 },
      { ...refundBody, refundAmountCents: -1 },
      { ...refundBody, refundAmountCents: 1.5 },
      { ...refundBody, refundMinutes: 0 },
      { ...refundBody, refundedSoFarCents: undefined },
      { ...refundBody, refundedSoFarCents: -1 },
      { ...refundBody, reason: "" },
    ]) {
      expect(await status(load, bad), JSON.stringify(bad)).toBe(400);
    }
    expect(refundPurchasedHours).not.toHaveBeenCalled();
  });

  it("refund: acts on the purchase in the address, inside the officer's organization", async () => {
    await (await routes[2].load()).POST(post(refundBody), params);
    expect(refundPurchasedHours).toHaveBeenCalledWith("org-1", "purchase-1", refundBody, session);
  });

  it("passes a refusal from the settling code on as an error, not as success", async () => {
    const { PtaError } = await import("@/lib/labs/pta/errors");
    settlePayment.mockRejectedValue(new PtaError("PTA_VOLUNTEER_CHECKOUT_IN_PROGRESS", "Stripe can still see this payment"));
    const res = await (await routes[0].load()).POST(post(settleBody), params);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await res.json()).ok).toBe(false);
  });
});

describe("missed Stripe messages", () => {
  it("the catch-up of missed messages also fetches refunds that failed later", async () => {
    const { CONNECT_EVENT_TYPES } = await import("@/lib/stripe-webhooks/connect-events");
    expect(CONNECT_EVENT_TYPES).toContain("refund.updated");
  });
});
