import { beforeEach, describe, expect, it, vi } from "vitest";

/** The family search on the payments page: who may use it, which organization it searches, and its limit. */
const guard = vi.fn();
const available = vi.fn();
vi.mock("@/lib/labs/pta/volunteer-hours/guard", () => ({
  requireVolunteerHoursAuditAccess: (...a: unknown[]) => guard(...a),
  checkVolunteerHoursAvailable: (...a: unknown[]) => available(...a),
}));
const search = vi.fn();
vi.mock("@/lib/labs/pta/volunteer-hours/household-payments", () => ({ searchPaymentHouseholds: (...a: unknown[]) => search(...a) }));
const rateLimit = vi.fn();
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: (...a: unknown[]) => rateLimit(...a) }));

const params = { params: Promise.resolve({ periodId: "period-1" }) };
const get = (query: string) => new Request(`https://x.test/api?${query}`);
const call = async (query = "q=okafor") => (await import("../route")).GET(get(query), params);
const can = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  can.mockReturnValue(true);
  guard.mockResolvedValue({ organizationId: "org-1", can });
  available.mockResolvedValue(true);
  rateLimit.mockResolvedValue(null);
  search.mockResolvedValue({ results: [], more: false });
});

describe("GET periods/:periodId/households", () => {
  it("needs the payments permission, checked on the server", async () => {
    await call();
    expect(guard).toHaveBeenCalledWith("pta:volunteer-payments:record-offline");
  });

  it("searches only the officer's own organization, whatever the request says", async () => {
    await call("q=okafor&organizationId=org-2");
    expect(search).toHaveBeenCalledWith("org-1", "period-1", "okafor", { canRecordOffline: true, canSettle: true });
    expect(JSON.stringify(search.mock.calls)).not.toContain("org-2");
  });

  it("finds nothing for someone without the permission, or signed out", async () => {
    const { ForbiddenError, UnauthenticatedError } = await import("@/lib/auth-guards");
    guard.mockRejectedValueOnce(new ForbiddenError());
    expect((await call()).status).toBe(403);
    guard.mockRejectedValueOnce(new UnauthenticatedError());
    expect((await call()).status).toBe(401);
    expect(search).not.toHaveBeenCalled();
  });

  it("offers recording only while buyouts are on, and settling only with the refund permission", async () => {
    available.mockResolvedValue(false);
    can.mockImplementation((p: string) => p !== "pta:volunteer-payments:refund");
    await call();
    expect(search.mock.calls[0][3]).toEqual({ canRecordOffline: false, canSettle: false });
  });

  it("stops before checking anything when the limit is reached", async () => {
    rateLimit.mockResolvedValue(Response.json({ ok: false }, { status: 429 }));
    expect((await call()).status).toBe(429);
    expect(rateLimit.mock.calls[0][0]).toMatchObject({ scope: "api:pta:volunteer-payments:household-search", limit: 60 });
    expect(guard).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });
});
