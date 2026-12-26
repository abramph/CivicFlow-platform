import { beforeEach, describe, expect, it, vi } from "vitest";

/** With buyouts off, no new leftover-hour charge is posted and no new payment page is made for one. */
const access = vi.fn();
const household = vi.fn();
const newCharges = vi.fn();
vi.mock("@/lib/labs/pta/volunteer-hours/guard", () => ({
  requireVolunteerHoursAccess: (...a: unknown[]) => access(...a),
  requireVolunteerHoursHouseholdAccess: (...a: unknown[]) => household(...a),
  requireNewVolunteerChargesAllowed: (...a: unknown[]) => newCharges(...a),
}));
const post = vi.fn();
vi.mock("@/lib/labs/pta/volunteer-hours/assessments", () => ({ postAssessmentBatch: (...a: unknown[]) => post(...a) }));
const checkout = vi.fn();
vi.mock("@/lib/labs/pta/volunteer-hours/assessment-payments", () => ({ createVolunteerAssessmentCheckout: (...a: unknown[]) => checkout(...a) }));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));

const request = () => new Request("https://x.test", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
const routes = [
  {
    name: "post a leftover-hour batch",
    call: async () => (await import("../periods/[periodId]/assessments/[batchId]/post/route")).POST(request(), { params: Promise.resolve({ batchId: "batch-1" }) }),
    work: post,
  },
  {
    name: "pay a leftover-hour charge online",
    call: async () => (await import("../my-household/assessments/[chargeId]/checkout/route")).POST(request(), { params: Promise.resolve({ chargeId: "charge-1" }) }),
    work: checkout,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  access.mockResolvedValue({ organizationId: "org-1", session: { userId: "officer-1" } });
  household.mockResolvedValue({ organizationId: "org-1", session: { userId: "parent-1" }, adult: { householdId: "household-1" } });
  newCharges.mockResolvedValue(undefined);
  post.mockResolvedValue({ charges: [], batchFullyPosted: true, remainingLineCount: 0 });
  checkout.mockResolvedValue({ url: "https://checkout.example.test" });
});

describe.each(routes)("$name", ({ call, work }) => {
  it("is refused while buyouts are off for the organization", async () => {
    const { PtaError } = await import("@/lib/labs/pta/errors");
    newCharges.mockRejectedValue(new PtaError("PTA_VOLUNTEER_BUYOUT_DISABLED", "off"));
    expect((await call()).status).toBe(403);
    expect(newCharges).toHaveBeenCalledWith("org-1");
    expect(work).not.toHaveBeenCalled();
  });

  it("still needs the leftover-hour switch itself", async () => {
    const { PtaError } = await import("@/lib/labs/pta/errors");
    access.mockRejectedValue(new PtaError("PTA_VOLUNTEER_ASSESSMENTS_DISABLED", "off"));
    household.mockRejectedValue(new PtaError("PTA_VOLUNTEER_ASSESSMENTS_DISABLED", "off"));
    expect((await call()).status).toBe(403);
    expect(work).not.toHaveBeenCalled();
  });

  it("goes ahead when both are on", async () => {
    expect((await call()).status).toBeLessThan(300);
    expect(work).toHaveBeenCalledTimes(1);
  });
});
