import { beforeEach, describe, expect, it, vi } from "vitest";

const findManyMembership = vi.fn();
const findManyOrgMember = vi.fn();
const findManyPtaHouseholdAdult = vi.fn();

// Nobody in these tests has left; member-standing has its own database test.
vi.mock("@/lib/member-standing", async (original) => ({
  ...(await original<typeof import("@/lib/member-standing")>()),
  closedOrganizationsFor: async () => ({ ended: new Set(), staleHouseholdLink: new Set() }),
  findEndedPeople: async () => new Set(),
  inviteRefusals: async () => new Map(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    organizationMembership: {
      findMany: (...args: unknown[]) => findManyMembership(...args),
    },
    orgMember: {
      findMany: (...args: unknown[]) => findManyOrgMember(...args),
    },
    ptaHouseholdAdult: {
      findMany: (...args: unknown[]) => findManyPtaHouseholdAdult(...args),
    },
  },
}));

const getCookie = vi.fn();
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: getCookie }),
}));

import { getUserOrgMemberships, resolveActiveOrganization, ACTIVE_ORG_COOKIE } from "@/lib/org-context";

function membershipRow(overrides: Partial<{
  organizationId: string;
  role: string;
  joinedAt: Date;
  organization: { id: string; name: string; logoUrl: string | null };
}> = {}) {
  return {
    organizationId: "org-a",
    role: "STAFF",
    joinedAt: new Date("2024-01-01"),
    organization: { id: "org-a", name: "Org A", logoUrl: null },
    ...overrides,
  };
}

describe("getUserOrgMemberships", () => {
  beforeEach(() => {
    findManyMembership.mockReset();
    findManyOrgMember.mockReset();
    findManyPtaHouseholdAdult.mockReset().mockResolvedValue([]);
    getCookie.mockReset();
  });

  it("returns an empty list when the user has no active memberships or PTA households", async () => {
    findManyMembership.mockResolvedValueOnce([]);

    const result = await getUserOrgMemberships("user-1");

    expect(result).toEqual([]);
    expect(findManyOrgMember).not.toHaveBeenCalled();
  });

  it("only queries active memberships in active organizations", async () => {
    findManyMembership.mockResolvedValueOnce([]);

    await getUserOrgMemberships("user-1");

    expect(findManyMembership).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "user-1", status: "active", organization: { status: "active" } },
      })
    );
  });

  it("attaches memberId/memberStatus from OrgMember when a constituent record exists", async () => {
    findManyMembership.mockResolvedValueOnce([
      membershipRow({ organizationId: "org-a", role: "MEMBER" }),
      membershipRow({
        organizationId: "org-b",
        role: "ORG_ADMIN",
        organization: { id: "org-b", name: "Org B", logoUrl: "https://example.com/logo.png" },
      }),
    ]);
    findManyOrgMember.mockResolvedValueOnce([
      { id: "member-1", organizationId: "org-a", membershipStatus: "active" },
    ]);

    const result = await getUserOrgMemberships("user-1");

    expect(result).toEqual([
      {
        organizationId: "org-a",
        organizationName: "Org A",
        organizationLogoUrl: null,
        role: "MEMBER",
        memberId: "member-1",
        memberStatus: "active",
        isPtaHouseholdOnly: false,
      },
      {
        organizationId: "org-b",
        organizationName: "Org B",
        organizationLogoUrl: "https://example.com/logo.png",
        role: "ORG_ADMIN",
        memberId: null,
        memberStatus: null,
        isPtaHouseholdOnly: false,
      },
    ]);
  });

  it("adds a synthetic MEMBER entry for a PTA household adult with no OrganizationMembership, when the org is PTA-vertical (PR #40 — no Labs check involved)", async () => {
    findManyMembership.mockResolvedValueOnce([]);
    findManyPtaHouseholdAdult.mockReset().mockResolvedValueOnce([
      {
        organizationId: "org-pta",
        createdAt: new Date("2024-03-01"),
        organization: { id: "org-pta", name: "Pine Grove PTA", logoUrl: null, primaryVertical: "PTA" },
      },
    ]);

    const result = await getUserOrgMemberships("user-parent");

    expect(findManyOrgMember).not.toHaveBeenCalled();
    expect(result).toEqual([
      {
        organizationId: "org-pta",
        organizationName: "Pine Grove PTA",
        organizationLogoUrl: null,
        primaryVertical: "PTA",
        role: "MEMBER",
        memberId: null,
        memberStatus: null,
        isPtaHouseholdOnly: true,
      },
    ]);
  });

  it("excludes a PTA household adult entry when the org's primaryVertical isn't PTA — a household link at a non-PTA org (e.g. after a Platform Admin correction) grants nothing", async () => {
    findManyMembership.mockResolvedValueOnce([]);
    findManyPtaHouseholdAdult.mockReset().mockResolvedValueOnce([
      {
        organizationId: "org-pta",
        createdAt: new Date("2024-03-01"),
        organization: { id: "org-pta", name: "Pine Grove PTA", logoUrl: null, primaryVertical: "COMMUNITY" },
      },
    ]);

    const result = await getUserOrgMemberships("user-parent");

    expect(result).toEqual([]);
  });

  it("does not duplicate an org where the user already has a real OrganizationMembership and is also a household adult", async () => {
    findManyMembership.mockResolvedValueOnce([
      membershipRow({
        organizationId: "org-pta",
        role: "STAFF",
        organization: { id: "org-pta", name: "Pine Grove PTA", logoUrl: null },
      }),
    ]);
    findManyOrgMember.mockResolvedValueOnce([]);
    findManyPtaHouseholdAdult.mockReset().mockResolvedValueOnce([
      {
        organizationId: "org-pta",
        createdAt: new Date("2024-03-01"),
        organization: { id: "org-pta", name: "Pine Grove PTA", logoUrl: null },
      },
    ]);

    const result = await getUserOrgMemberships("user-president");

    expect(result).toEqual([
      {
        organizationId: "org-pta",
        organizationName: "Pine Grove PTA",
        organizationLogoUrl: null,
        role: "STAFF",
        memberId: null,
        memberStatus: null,
        isPtaHouseholdOnly: false,
      },
    ]);
  });

  it("reports a conventional membership's RAW stored primaryVertical directly — this list is read on every session hydration for every org, so any per-entry reconciliation would be extra, avoidable database load; only the active org's vertical is what actually drives the UI (via resolveSessionIdentity)", async () => {
    findManyMembership.mockResolvedValueOnce([
      membershipRow({ organizationId: "org-pta", organization: { id: "org-pta", name: "Pine Grove PTA", logoUrl: null, primaryVertical: "PTA" } as never }),
    ]);
    findManyOrgMember.mockResolvedValueOnce([]);

    const result = await getUserOrgMemberships("user-staff");

    expect(result[0].primaryVertical).toBe("PTA");
  });
});

describe("resolveActiveOrganization", () => {
  beforeEach(() => {
    findManyMembership.mockReset();
    findManyOrgMember.mockReset();
    findManyPtaHouseholdAdult.mockReset().mockResolvedValue([]);
    getCookie.mockReset();
    getCookie.mockReturnValue(undefined);
  });

  it("returns null when the user has zero memberships", async () => {
    findManyMembership.mockResolvedValueOnce([]);

    const result = await resolveActiveOrganization("user-1");

    expect(result).toBeNull();
  });

  it("falls back to the oldest membership when no requestedOrgId or cookie is set", async () => {
    findManyMembership.mockResolvedValueOnce([
      membershipRow({ organizationId: "org-old", joinedAt: new Date("2023-01-01") }),
      membershipRow({ organizationId: "org-new", joinedAt: new Date("2024-06-01") }),
    ]);
    findManyOrgMember.mockResolvedValueOnce([]);

    const result = await resolveActiveOrganization("user-1");

    expect(result?.organizationId).toBe("org-old");
  });

  it("prefers a valid requestedOrgId over the cookie and the oldest membership", async () => {
    findManyMembership.mockResolvedValueOnce([
      membershipRow({ organizationId: "org-old", joinedAt: new Date("2023-01-01") }),
      membershipRow({ organizationId: "org-new", joinedAt: new Date("2024-06-01") }),
    ]);
    findManyOrgMember.mockResolvedValueOnce([]);
    getCookie.mockReturnValue({ value: "org-old" });

    const result = await resolveActiveOrganization("user-1", "org-new");

    expect(result?.organizationId).toBe("org-new");
  });

  it("ignores an invalid requestedOrgId the user doesn't belong to, falling back to the cookie", async () => {
    findManyMembership.mockResolvedValueOnce([
      membershipRow({ organizationId: "org-old", joinedAt: new Date("2023-01-01") }),
      membershipRow({ organizationId: "org-new", joinedAt: new Date("2024-06-01") }),
    ]);
    findManyOrgMember.mockResolvedValueOnce([]);
    getCookie.mockReturnValue({ value: "org-new" });

    const result = await resolveActiveOrganization("user-1", "org-not-a-member-of");

    expect(getCookie).toHaveBeenCalledWith(ACTIVE_ORG_COOKIE);
    expect(result?.organizationId).toBe("org-new");
  });

  it("ignores an invalid/stale cookie value, falling back to the oldest membership", async () => {
    findManyMembership.mockResolvedValueOnce([
      membershipRow({ organizationId: "org-old", joinedAt: new Date("2023-01-01") }),
      membershipRow({ organizationId: "org-new", joinedAt: new Date("2024-06-01") }),
    ]);
    findManyOrgMember.mockResolvedValueOnce([]);
    getCookie.mockReturnValue({ value: "org-stale-no-longer-a-member" });

    const result = await resolveActiveOrganization("user-1");

    expect(result?.organizationId).toBe("org-old");
  });
});
