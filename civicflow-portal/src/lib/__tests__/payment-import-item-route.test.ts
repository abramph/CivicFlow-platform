import { beforeEach, describe, expect, it, vi } from "vitest";

const requirePermission = vi.fn();
vi.mock("@/lib/auth-guards", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth-guards")>();
  return { ...actual, requirePermission: (...args: unknown[]) => requirePermission(...args) };
});
vi.mock("@/lib/audit", () => ({ createAuditEvent: vi.fn().mockResolvedValue(undefined) }));

const itemFindFirst = vi.fn();
const itemUpdate = vi.fn();
const orgMemberFindFirst = vi.fn();
const duesChargeFindFirst = vi.fn();
const campaignFindFirst = vi.fn();
const eventFindFirst = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    paymentImportItem: {
      findFirst: (...args: unknown[]) => itemFindFirst(...args),
      update: (...args: unknown[]) => itemUpdate(...args),
    },
    orgMember: { findFirst: (...args: unknown[]) => orgMemberFindFirst(...args) },
    duesCharge: { findFirst: (...args: unknown[]) => duesChargeFindFirst(...args) },
    campaign: { findFirst: (...args: unknown[]) => campaignFindFirst(...args) },
    event: { findFirst: (...args: unknown[]) => eventFindFirst(...args) },
  },
}));

import { PATCH } from "@/app/api/payments/imports/[id]/items/[itemId]/route";

function patch(body: Record<string, unknown>) {
  const request = new Request("https://portal.test/api/payments/imports/batch-1/items/item-1", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return PATCH(request, { params: Promise.resolve({ id: "batch-1", itemId: "item-1" }) });
}

describe("PATCH /api/payments/imports/[id]/items/[itemId] — tenant validation of matched references", () => {
  beforeEach(() => {
    requirePermission.mockReset().mockResolvedValue({
      session: { userId: "treasurer-1", userEmail: "treasurer@example.test" },
      organizationId: "org-1",
    });
    itemFindFirst.mockReset().mockResolvedValue({ id: "item-1", batchId: "batch-1", organizationId: "org-1", verificationStatus: "PENDING_REVIEW" });
    itemUpdate.mockReset().mockResolvedValue({ id: "item-1" });
    orgMemberFindFirst.mockReset().mockResolvedValue({ id: "ok" });
    duesChargeFindFirst.mockReset().mockResolvedValue({ id: "ok" });
    campaignFindFirst.mockReset().mockResolvedValue({ id: "ok" });
    eventFindFirst.mockReset().mockResolvedValue({ id: "ok" });
  });

  it.each([
    ["matchedMemberId", orgMemberFindFirst, "Member not found in organization"],
    ["matchedDuesChargeId", duesChargeFindFirst, "Dues charge not found in organization"],
    ["matchedCampaignId", campaignFindFirst, "Campaign not found in organization"],
    ["matchedEventId", eventFindFirst, "Event not found in organization"],
  ] as const)("rejects a %s from another organization without updating the item", async (field, lookup, message) => {
    lookup.mockResolvedValueOnce(null);

    const response = await patch({ [field]: "foreign-id" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: message });
    expect(lookup).toHaveBeenCalledWith({ where: { id: "foreign-id", organizationId: "org-1" }, select: { id: true } });
    expect(itemUpdate).not.toHaveBeenCalled();
  });

  it("saves same-organization references and clears empty ones without any lookup", async () => {
    const response = await patch({ matchedMemberId: "member-1", matchedDuesChargeId: "", matchedCampaignId: null, matchedEventId: "event-1", verificationStatus: "VERIFIED" });

    expect(response.status).toBe(200);
    expect(duesChargeFindFirst).not.toHaveBeenCalled();
    expect(campaignFindFirst).not.toHaveBeenCalled();
    expect(itemUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "item-1" },
      data: expect.objectContaining({ matchedMemberId: "member-1", matchedDuesChargeId: null, matchedCampaignId: null, matchedEventId: "event-1", verificationStatus: "VERIFIED" }),
    }));
  });
});
