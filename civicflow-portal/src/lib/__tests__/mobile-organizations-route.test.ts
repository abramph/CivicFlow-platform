import { beforeEach, describe, expect, it, vi } from "vitest";

const findManyMembership = vi.fn();
const findManyOrgMember = vi.fn();
const findManyHouseholdAdult = vi.fn();
const findUniqueUser = vi.fn();

// Nobody in these tests has left; member-standing has its own database test.
vi.mock("@/lib/member-standing", async (original) => ({
  ...(await original<typeof import("@/lib/member-standing")>()),
  closedOrganizationsFor: async () => ({ ended: new Set(), staleHouseholdLink: new Set() }),
  findEndedPeople: async () => new Set(),
  inviteRefusals: async () => new Map(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    organizationMembership: { findMany: (...args: unknown[]) => findManyMembership(...args) },
    orgMember: { findMany: (...args: unknown[]) => findManyOrgMember(...args) },
    ptaHouseholdAdult: { findMany: (...args: unknown[]) => findManyHouseholdAdult(...args) },
    user: { findUnique: (...args: unknown[]) => findUniqueUser(...args) },
  },
}));

const getEffectivePermissions = vi.fn();
vi.mock("@/lib/role-permissions", () => ({
  getEffectivePermissions: (...args: unknown[]) => getEffectivePermissions(...args),
}));

const resolveMobileAdminCapabilities = vi.fn();
vi.mock("@/lib/mobile-admin", () => ({
  resolveMobileAdminCapabilities: (...args: unknown[]) => resolveMobileAdminCapabilities(...args),
}));

import { GET } from "@/app/api/mobile/organizations/route";
import { signAccessToken } from "@/lib/mobile-auth";

const NO_ADMIN_ACCESS = { available: false, role: null, adminCapabilities: [] };

function request() {
  return new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: "Bearer test-token" } });
}

beforeEach(() => {
  findManyMembership.mockReset();
  findManyOrgMember.mockReset();
  findManyHouseholdAdult.mockReset();
  findUniqueUser.mockReset();
  getEffectivePermissions.mockReset();
  resolveMobileAdminCapabilities.mockReset();
  resolveMobileAdminCapabilities.mockResolvedValue(NO_ADMIN_ACCESS);
  findUniqueUser.mockResolvedValue({ id: "user-1", email: "user@example.com", mobileTokenVersion: 0 });
  // Fallbacks so a test only has to describe the calls it cares about. The
  // route now makes a second orgMember.findMany — the role-agnostic pass that
  // resolves a constituent identity for staff/owner rows — which would
  // otherwise fall off the end of the mockResolvedValueOnce queue.
  findManyMembership.mockResolvedValue([]);
  findManyOrgMember.mockResolvedValue([]);
  findManyHouseholdAdult.mockResolvedValue([]);
});

describe("GET /api/mobile/organizations", () => {
  it("still returns a regular MEMBER-role org exactly as before (no regression)", async () => {
    findManyMembership.mockResolvedValueOnce([
      { organizationId: "org-a", organization: { id: "org-a", name: "Sample Org", logoUrl: null, primaryVertical: "COMMUNITY" }, joinedAt: new Date() },
    ]);
    findManyOrgMember.mockResolvedValueOnce([{ id: "member-1", organizationId: "org-a", firstName: "Jamie", lastName: "Lee", membershipStatus: "active", isDelinquent: false }]);
    findManyHouseholdAdult.mockResolvedValueOnce([]);
    // staff-membership query reuses the same mock; second call returns empty
    findManyMembership.mockResolvedValueOnce([]);

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data).toEqual([
      expect.objectContaining({ organizationId: "org-a", memberId: "member-1", firstName: "Jamie", pta: null }),
    ]);
    expect(body.data[0].capability).toEqual(
      expect.objectContaining({ primaryVertical: "COMMUNITY", landingPage: "dashboard" })
    );
    expect(body.data[0].capability.supportedModules).not.toContain("volunteers");
  });

  it("returns a pure PTA parent's org even with zero OrganizationMembership rows — the load-bearing fix (PR #40: gated on primaryVertical, not Labs)", async () => {
    findManyMembership.mockResolvedValueOnce([]); // no MEMBER-role memberships
    findManyOrgMember.mockResolvedValueOnce([]);
    findManyHouseholdAdult.mockResolvedValueOnce([
      { id: "adult-1", organizationId: "org-pta", name: "Casey Kim", organization: { id: "org-pta", name: "Pine Grove School PTA", logoUrl: null, primaryVertical: "PTA" }, household: { displayName: "Kim Family", orgMemberId: null } },
    ]);
    findManyMembership.mockResolvedValueOnce([]); // no staff memberships either

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data).toEqual([
      expect.objectContaining({
        organizationId: "org-pta",
        memberId: null,
        firstName: "Casey",
        pta: expect.objectContaining({ householdAdultId: "adult-1", isOfficer: false }),
      }),
    ]);
    expect(body.data[0].capability).toEqual(
      expect.objectContaining({ primaryVertical: "PTA", terminology: expect.objectContaining({ member: "Parent" }) })
    );
    expect(body.data[0].capability.supportedModules).toContain("volunteers");
  });

  it("excludes a household adult's org entirely when it isn't PTA-vertical — capability must not outlive the org's actual vertical", async () => {
    findManyMembership.mockResolvedValueOnce([]);
    findManyOrgMember.mockResolvedValueOnce([]);
    findManyHouseholdAdult.mockResolvedValueOnce([
      { id: "adult-1", organizationId: "org-pta", name: "Casey Kim", organization: { id: "org-pta", name: "Pine Grove School PTA", logoUrl: null, primaryVertical: "COMMUNITY" }, household: { displayName: "Kim Family", orgMemberId: null } },
    ]);
    findManyMembership.mockResolvedValueOnce([]);

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data).toEqual([]);
  });

  it("surfaces a PTA officer org only when they hold checkin or hours-approve permission there", async () => {
    findManyMembership
      .mockResolvedValueOnce([]) // MEMBER-role query
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-pta", role: "STAFF", organization: { id: "org-pta", name: "Pine Grove School PTA", logoUrl: null, status: "active", primaryVertical: "PTA" } }]);
    findManyOrgMember.mockResolvedValueOnce([]);
    findManyHouseholdAdult.mockResolvedValueOnce([]);
    getEffectivePermissions.mockResolvedValueOnce(["pta:volunteers:checkin"]);

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data).toEqual([
      expect.objectContaining({ organizationId: "org-pta", pta: expect.objectContaining({ isOfficer: true, canCheckIn: true, canApproveHours: false }) }),
    ]);
  });

  it("excludes a staff member with no PTA-relevant permission — officer admin with nothing to do here shouldn't appear", async () => {
    findManyMembership
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-pta", role: "FINANCE", organization: { id: "org-pta", name: "Pine Grove School PTA", logoUrl: null, status: "active", primaryVertical: "PTA" } }]);
    findManyOrgMember.mockResolvedValueOnce([]);
    findManyHouseholdAdult.mockResolvedValueOnce([]);
    getEffectivePermissions.mockResolvedValueOnce(["pta:dues:manage"]); // no checkin/approve

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data).toEqual([]);
  });

  it("excludes a staff member from a non-PTA-vertical org even if their role would otherwise hold PTA permissions", async () => {
    findManyMembership
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-a", role: "STAFF", organization: { id: "org-a", name: "Sample Org", logoUrl: null, status: "active", primaryVertical: "COMMUNITY" } }]);
    findManyOrgMember.mockResolvedValueOnce([]);
    findManyHouseholdAdult.mockResolvedValueOnce([]);

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data).toEqual([]);
    expect(getEffectivePermissions).not.toHaveBeenCalled();
  });

  it("merges a single org that is BOTH a household adult AND an officer identity into one row", async () => {
    findManyMembership
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-pta", role: "ORG_OWNER", organization: { id: "org-pta", name: "Pine Grove School PTA", logoUrl: null, status: "active", primaryVertical: "PTA" } }]);
    findManyOrgMember.mockResolvedValueOnce([]);
    findManyHouseholdAdult.mockResolvedValueOnce([
      { id: "adult-1", organizationId: "org-pta", name: "Alex Morgan", organization: { id: "org-pta", name: "Pine Grove School PTA", logoUrl: null, primaryVertical: "PTA" }, household: { displayName: "Morgan Family", orgMemberId: null } },
    ]);
    getEffectivePermissions.mockResolvedValueOnce(["pta:volunteers:checkin", "pta:volunteer-hours:approve"]);

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toEqual(
      expect.objectContaining({
        organizationId: "org-pta",
        pta: expect.objectContaining({ householdAdultId: "adult-1", isOfficer: true, canCheckIn: true, canApproveHours: true }),
      })
    );
  });

  it("surfaces a non-PTA officer's org via general adminCapabilities alone — the Mobile Admin program's load-bearing fix (a Community/HOA/Union officer with no PTA signal and no personal OrgMember previously got zero rows at all)", async () => {
    findManyMembership
      .mockResolvedValueOnce([]) // MEMBER-role query
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-hoa", role: "ORG_OWNER", organization: { id: "org-hoa", name: "Oak Ridge HOA", logoUrl: null, status: "active", primaryVertical: "HOA" } }]);
    findManyOrgMember.mockResolvedValueOnce([]);
    findManyHouseholdAdult.mockResolvedValueOnce([]);
    resolveMobileAdminCapabilities.mockResolvedValueOnce({ available: true, role: "ORG_OWNER", adminCapabilities: ["adminDashboard", "manageHoaProperties"] });

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toEqual(expect.objectContaining({ organizationId: "org-hoa", pta: null }));
    expect(body.data[0].capability.adminCapabilities).toEqual(["adminDashboard", "manageHoaProperties"]);
    expect(body.data[0].capability.supportedModules).toContain("admin");
    // getEffectivePermissions is only called on the PTA-only checkin/approve
    // path — a non-PTA org must never invoke it directly from this route.
    expect(getEffectivePermissions).not.toHaveBeenCalled();
  });

  it("excludes a staff member's org entirely when resolveMobileAdminCapabilities returns unavailable and there's no PTA signal either", async () => {
    findManyMembership
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-hoa", role: "STAFF", organization: { id: "org-hoa", name: "Oak Ridge HOA", logoUrl: null, status: "active", primaryVertical: "HOA" } }]);
    findManyOrgMember.mockResolvedValueOnce([]);
    findManyHouseholdAdult.mockResolvedValueOnce([]);
    resolveMobileAdminCapabilities.mockResolvedValueOnce({ available: false, role: null, adminCapabilities: [] });

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data).toEqual([]);
  });

  it("merges PTA officer signal AND general adminCapabilities into the same row when both are present for the same org", async () => {
    findManyMembership
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-pta", role: "ORG_OWNER", organization: { id: "org-pta", name: "Pine Grove School PTA", logoUrl: null, status: "active", primaryVertical: "PTA" } }]);
    findManyOrgMember.mockResolvedValueOnce([]);
    findManyHouseholdAdult.mockResolvedValueOnce([]);
    getEffectivePermissions.mockResolvedValueOnce(["pta:volunteers:checkin"]);
    resolveMobileAdminCapabilities.mockResolvedValueOnce({ available: true, role: "ORG_OWNER", adminCapabilities: ["adminDashboard", "managePtaVolunteers"] });

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data).toHaveLength(1);
    expect(body.data[0].pta).toEqual(expect.objectContaining({ isOfficer: true, canCheckIn: true }));
    expect(body.data[0].capability.adminCapabilities).toEqual(["adminDashboard", "managePtaVolunteers"]);
  });

  it("does not surface adminCapabilities for a plain member/PTA-parent row with no staff membership at all", async () => {
    findManyMembership.mockResolvedValueOnce([
      { organizationId: "org-a", organization: { id: "org-a", name: "Sample Org", logoUrl: null, primaryVertical: "COMMUNITY" }, joinedAt: new Date() },
    ]);
    findManyOrgMember.mockResolvedValueOnce([{ id: "member-1", organizationId: "org-a", firstName: "Jamie", lastName: "Lee", membershipStatus: "active", isDelinquent: false }]);
    findManyHouseholdAdult.mockResolvedValueOnce([]);
    findManyMembership.mockResolvedValueOnce([]); // no staff memberships

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data[0].capability.adminCapabilities).toEqual([]);
    expect(body.data[0].capability.supportedModules).not.toContain("admin");
    expect(resolveMobileAdminCapabilities).not.toHaveBeenCalled();
  });
});

/**
 * Administrative role and constituent identity are separate concepts, and a
 * login may hold both. Because OrganizationMembership is unique per (user,
 * org), that dual identity is necessarily expressed as a staff-role membership
 * PLUS an OrgMember linked by userId — never two membership rows. The staff
 * branch used to hardcode memberId: null, so such a user reported no member
 * identity and every member-facing screen went dark for them.
 */
describe("GET /api/mobile/organizations — dual identity (staff/owner who is also a member)", () => {
  const ownerMembership = {
    id: "membership-owner",
    organizationId: "org-a",
    role: "ORG_OWNER",
    organization: { id: "org-a", name: "APH Technologies, LLC", logoUrl: null, status: "active", primaryVertical: "COMMUNITY" },
  };

  it("resolves memberId for an ORG_OWNER who has a linked OrgMember", async () => {
    findManyMembership.mockResolvedValueOnce([]).mockResolvedValueOnce([ownerMembership]);
    findManyOrgMember
      .mockResolvedValueOnce([]) // MEMBER-role branch finds nothing
      .mockResolvedValueOnce([{ id: "member-owner", organizationId: "org-a", firstName: "Abram", lastName: "Harris", membershipStatus: "active", isDelinquent: false }]);
    resolveMobileAdminCapabilities.mockResolvedValueOnce({ available: true, role: "ORG_OWNER", adminCapabilities: ["adminDashboard"] });

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toEqual(
      expect.objectContaining({ organizationId: "org-a", memberId: "member-owner", firstName: "Abram", lastName: "Harris" })
    );
    // Administrative capability is unaffected — the two identities coexist.
    expect(body.data[0].capability.adminCapabilities).toEqual(["adminDashboard"]);
  });

  it("resolves memberId for a STAFF login who has a linked OrgMember", async () => {
    findManyMembership.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...ownerMembership, id: "membership-staff", role: "STAFF" }]);
    findManyOrgMember
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "member-staff", organizationId: "org-a", firstName: "Sam", lastName: "Reed", membershipStatus: "active", isDelinquent: false }]);
    resolveMobileAdminCapabilities.mockResolvedValueOnce({ available: true, role: "STAFF", adminCapabilities: ["adminDashboard"] });

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data[0]).toEqual(expect.objectContaining({ memberId: "member-staff", firstName: "Sam" }));
  });

  it("leaves memberId null for a staff/owner with no linked OrgMember", async () => {
    findManyMembership.mockResolvedValueOnce([]).mockResolvedValueOnce([ownerMembership]);
    findManyOrgMember.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    resolveMobileAdminCapabilities.mockResolvedValueOnce({ available: true, role: "ORG_OWNER", adminCapabilities: ["adminDashboard"] });

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data[0]).toEqual(expect.objectContaining({ organizationId: "org-a", memberId: null }));
  });

  it("keeps a conventional MEMBER's memberId resolved by the original branch, not the fallback pass", async () => {
    findManyMembership
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-b", role: "MEMBER", joinedAt: new Date(0), organization: { id: "org-b", name: "Riverdale", logoUrl: null, primaryVertical: "COMMUNITY" } }])
      .mockResolvedValueOnce([]);
    findManyOrgMember.mockResolvedValueOnce([
      { id: "member-1", organizationId: "org-b", firstName: "Jamie", lastName: "Lee", membershipStatus: "active", isDelinquent: false },
    ]);

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data[0]).toEqual(expect.objectContaining({ memberId: "member-1" }));
    // Nothing was left unresolved, so the second lookup never runs.
    expect(findManyOrgMember).toHaveBeenCalledTimes(1);
  });

  it("gives a PTA officer who is also a household adult their PTA identity, and preserves officer capability", async () => {
    findManyMembership
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-pta", role: "ORG_OWNER", organization: { id: "org-pta", name: "Pine Grove School PTA", logoUrl: null, status: "active", primaryVertical: "PTA" } }]);
    findManyHouseholdAdult.mockResolvedValueOnce([
      { id: "adult-1", organizationId: "org-pta", name: "Alex Morgan", organization: { id: "org-pta", name: "Pine Grove School PTA", logoUrl: null, primaryVertical: "PTA" }, household: { displayName: "Morgan Family", orgMemberId: null } },
    ]);
    getEffectivePermissions.mockResolvedValueOnce(["pta:volunteers:checkin", "pta:volunteer-hours:approve"]);

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toEqual(
      expect.objectContaining({
        organizationId: "org-pta",
        firstName: "Alex",
        pta: expect.objectContaining({ householdAdultId: "adult-1", isOfficer: true, canCheckIn: true }),
      })
    );
  });
});

/**
 * The mobile client's identity-sensitive reads are two-way switches with no
 * third branch (`hasMemberIdentity ? conventional : PTA`), so memberId doubles
 * as "is NOT a PTA parent" there. A household adult who also holds an
 * OrgMember must therefore keep memberId null for routing purposes, or the
 * client silently switches to conventional endpoints — which return
 * MobileEvent instead of PtaEvent, so isPtaEvent() fails and the RSVP control
 * disappears. Regression shipped in Build 9 and caught on device.
 */
describe("GET /api/mobile/organizations — PTA household routing wins over a linked OrgMember", () => {
  const ptaAdult = {
    id: "adult-1",
    organizationId: "org-pta",
    name: "Casey Kim",
    organization: { id: "org-pta", name: "Harris PTA", logoUrl: null, primaryVertical: "PTA" },
    household: { displayName: "Kim Family", orgMemberId: "member-billing" },
  };

  it("keeps memberId null for a PTA household adult who also has a linked OrgMember", async () => {
    findManyHouseholdAdult.mockResolvedValueOnce([ptaAdult]);
    // A real linked OrgMember exists for this user in this org — it is simply
    // not used for mobile identity routing, and is untouched in the database.
    findManyOrgMember.mockResolvedValue([
      { id: "member-linked", organizationId: "org-pta", firstName: "Casey", lastName: "Kim", membershipStatus: "active", isDelinquent: false },
    ]);

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toEqual(
      expect.objectContaining({
        organizationId: "org-pta",
        memberId: null,
        pta: expect.objectContaining({ householdAdultId: "adult-1" }),
      })
    );
  });

  it("keeps memberId null for a PTA officer who is also a household adult, without dropping officer capability", async () => {
    findManyMembership
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-pta", role: "ORG_OWNER", organization: { id: "org-pta", name: "Harris PTA", logoUrl: null, status: "active", primaryVertical: "PTA" } }]);
    findManyHouseholdAdult.mockResolvedValueOnce([ptaAdult]);
    findManyOrgMember.mockResolvedValue([
      { id: "member-linked", organizationId: "org-pta", firstName: "Casey", lastName: "Kim", membershipStatus: "active", isDelinquent: false },
    ]);
    getEffectivePermissions.mockResolvedValueOnce(["pta:volunteers:checkin", "pta:volunteer-hours:approve"]);

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data[0]).toEqual(
      expect.objectContaining({
        memberId: null,
        pta: expect.objectContaining({ householdAdultId: "adult-1", isOfficer: true, canCheckIn: true, canApproveHours: true }),
      })
    );
  });

  it("still resolves memberId for a staff/owner in a PTA org who is NOT a household adult", async () => {
    findManyMembership
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-pta", role: "STAFF", organization: { id: "org-pta", name: "Harris PTA", logoUrl: null, status: "active", primaryVertical: "PTA" } }]);
    findManyHouseholdAdult.mockResolvedValueOnce([]); // no household link
    findManyOrgMember
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "member-staff", organizationId: "org-pta", firstName: "Sam", lastName: "Reed", membershipStatus: "active", isDelinquent: false }]);
    getEffectivePermissions.mockResolvedValueOnce([]); // no PTA officer signal
    resolveMobileAdminCapabilities.mockResolvedValueOnce({ available: true, role: "STAFF", adminCapabilities: ["adminDashboard"] });

    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    const body = await response.json();

    expect(body.data[0]).toEqual(expect.objectContaining({ memberId: "member-staff" }));
  });
});

/**
 * Build 27 additive dual-role contract: `constituentMemberId` carries the
 * role-agnostic linked OrgMember for EVERY row (so new clients can read both
 * identities at once), while `memberId` keeps its exact legacy semantics for
 * fielded Build 25/26 clients. The household's shared billing OrgMember is
 * never surfaced as a constituent identity.
 */
describe("GET /api/mobile/organizations — constituentMemberId (Build 27 dual-role)", () => {
  const ptaAdult = {
    id: "adult-1",
    organizationId: "org-pta",
    name: "Casey Kim",
    organization: { id: "org-pta", name: "Harris PTA", logoUrl: null, primaryVertical: "PTA" },
    household: { displayName: "Kim Family", orgMemberId: "member-billing" },
  };

  async function fetchRows() {
    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    return (await response.json()).data;
  }

  it("populates constituentMemberId for a household adult with a personal OrgMember while memberId stays withheld", async () => {
    findManyHouseholdAdult.mockResolvedValueOnce([ptaAdult]);
    findManyOrgMember.mockResolvedValue([
      { id: "member-linked", organizationId: "org-pta", firstName: "Casey", lastName: "Kim", membershipStatus: "active", isDelinquent: false },
    ]);

    const rows = await fetchRows();
    expect(rows[0]).toEqual(
      expect.objectContaining({
        memberId: null,
        constituentMemberId: "member-linked",
        pta: expect.objectContaining({ householdAdultId: "adult-1", householdName: "Kim Family" }),
      })
    );
  });

  it("never surfaces the household's shared billing OrgMember as the caller's constituent identity", async () => {
    findManyHouseholdAdult.mockResolvedValueOnce([ptaAdult]);
    // The only linked OrgMember IS the household billing identity.
    findManyOrgMember.mockResolvedValue([
      { id: "member-billing", organizationId: "org-pta", firstName: "Kim", lastName: "Family", membershipStatus: "active", isDelinquent: false },
    ]);

    const rows = await fetchRows();
    expect(rows[0]).toEqual(expect.objectContaining({ memberId: null, constituentMemberId: null }));
  });

  it("keeps a household row's name and delinquency untouched by the constituent pass (fielded-client byte-compatibility)", async () => {
    findManyHouseholdAdult.mockResolvedValueOnce([ptaAdult]);
    findManyOrgMember.mockResolvedValue([
      { id: "member-linked", organizationId: "org-pta", firstName: "Different", lastName: "Name", membershipStatus: "lapsed", isDelinquent: true },
    ]);

    const rows = await fetchRows();
    expect(rows[0]).toEqual(
      expect.objectContaining({
        firstName: "Casey",
        lastName: "Kim",
        membershipStatus: null,
        isDelinquent: false,
        constituentMemberId: "member-linked",
      })
    );
  });

  it("mirrors memberId into constituentMemberId for a regular MEMBER row", async () => {
    findManyMembership.mockResolvedValueOnce([
      { organizationId: "org-a", organization: { id: "org-a", name: "Riverdale", logoUrl: null, primaryVertical: "COMMUNITY" }, joinedAt: new Date() },
    ]);
    findManyOrgMember.mockResolvedValueOnce([{ id: "member-1", organizationId: "org-a", firstName: "Jamie", lastName: "Lee", membershipStatus: "active", isDelinquent: false }]);

    const rows = await fetchRows();
    expect(rows[0]).toEqual(expect.objectContaining({ memberId: "member-1", constituentMemberId: "member-1" }));
  });

  it("sets both memberId and constituentMemberId for a staff/owner with a linked OrgMember and no household", async () => {
    findManyMembership
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-a", role: "ORG_OWNER", organization: { id: "org-a", name: "Riverdale", logoUrl: null, status: "active", primaryVertical: "COMMUNITY" } }]);
    findManyOrgMember
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "member-owner", organizationId: "org-a", firstName: "Abram", lastName: "Harris", membershipStatus: "active", isDelinquent: false }]);
    resolveMobileAdminCapabilities.mockResolvedValueOnce({ available: true, role: "ORG_OWNER", adminCapabilities: ["adminDashboard"] });

    const rows = await fetchRows();
    expect(rows[0]).toEqual(expect.objectContaining({ memberId: "member-owner", constituentMemberId: "member-owner" }));
  });
});

/**
 * Core Event RSVP — capability.rsvp is the explicit contract the mobile
 * client keys ALL RSVP routing/UI off (mode by vertical, canRsvp by the
 * caller's real identity), replacing the implicit `'myRsvp' in event` /
 * memberId-presence discrimination.
 */
describe("GET /api/mobile/organizations — rsvp capability contract", () => {
  async function fetchRows() {
    const token = await signAccessToken("user-1", 0);
    const response = await GET(new Request("https://portal.test/api/mobile/organizations", { headers: { Authorization: `Bearer ${token}` } }));
    return (await response.json()).data;
  }

  it("Community member → individual mode, canRsvp true, no guest counts", async () => {
    findManyMembership.mockResolvedValueOnce([
      { organizationId: "org-a", organization: { id: "org-a", name: "Riverdale", logoUrl: null, primaryVertical: "COMMUNITY" }, joinedAt: new Date() },
    ]);
    findManyOrgMember.mockResolvedValueOnce([{ id: "member-1", organizationId: "org-a", firstName: "Jamie", lastName: "Lee", membershipStatus: "active", isDelinquent: false }]);

    const rows = await fetchRows();
    expect(rows[0].capability.rsvp).toEqual({ mode: "individual", guestCounts: false, canRsvp: true });
  });

  it("Union member → individual mode, canRsvp true", async () => {
    findManyMembership.mockResolvedValueOnce([
      { organizationId: "org-u", organization: { id: "org-u", name: "Local 408", logoUrl: null, primaryVertical: "UNION" }, joinedAt: new Date() },
    ]);
    findManyOrgMember.mockResolvedValueOnce([{ id: "member-u", organizationId: "org-u", firstName: "Pat", lastName: "Ng", membershipStatus: "active", isDelinquent: false }]);

    const rows = await fetchRows();
    expect(rows[0].capability.rsvp).toEqual({ mode: "individual", guestCounts: false, canRsvp: true });
  });

  it("PTA household adult → household mode with guest counts, canRsvp true", async () => {
    findManyHouseholdAdult.mockResolvedValueOnce([
      { id: "adult-1", organizationId: "org-pta", name: "Casey Kim", organization: { id: "org-pta", name: "Harris PTA", logoUrl: null, primaryVertical: "PTA" }, household: { displayName: "Kim Family", orgMemberId: null } },
    ]);

    const rows = await fetchRows();
    expect(rows[0].capability.rsvp).toEqual({ mode: "household", guestCounts: true, canRsvp: true });
  });

  it("PTA officer WITHOUT a household link → household mode but canRsvp false, even with a linked OrgMember", async () => {
    findManyMembership
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-pta", role: "STAFF", organization: { id: "org-pta", name: "Harris PTA", logoUrl: null, status: "active", primaryVertical: "PTA" } }]);
    findManyOrgMember
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "member-staff", organizationId: "org-pta", firstName: "Sam", lastName: "Reed", membershipStatus: "active", isDelinquent: false }]);
    getEffectivePermissions.mockResolvedValueOnce(["pta:volunteers:checkin"]);

    const rows = await fetchRows();
    // The linked OrgMember resolves memberId for member-facing screens, but
    // must NOT unlock RSVP — household identity is the only RSVP identity in
    // a PTA org.
    expect(rows[0]).toEqual(expect.objectContaining({ memberId: "member-staff" }));
    expect(rows[0].capability.rsvp).toEqual({ mode: "household", guestCounts: true, canRsvp: false });
  });

  it("Community ORG_OWNER with a linked OrgMember → canRsvp true (dual identity)", async () => {
    findManyMembership
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-a", role: "ORG_OWNER", organization: { id: "org-a", name: "Riverdale", logoUrl: null, status: "active", primaryVertical: "COMMUNITY" } }]);
    findManyOrgMember
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "member-owner", organizationId: "org-a", firstName: "Abram", lastName: "Harris", membershipStatus: "active", isDelinquent: false }]);
    resolveMobileAdminCapabilities.mockResolvedValueOnce({ available: true, role: "ORG_OWNER", adminCapabilities: ["adminDashboard"] });

    const rows = await fetchRows();
    expect(rows[0].capability.rsvp).toEqual({ mode: "individual", guestCounts: false, canRsvp: true });
  });

  it("Community ORG_OWNER without an OrgMember (staff-only) → individual mode but canRsvp false", async () => {
    findManyMembership
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "membership-1", organizationId: "org-a", role: "ORG_OWNER", organization: { id: "org-a", name: "Riverdale", logoUrl: null, status: "active", primaryVertical: "COMMUNITY" } }]);
    resolveMobileAdminCapabilities.mockResolvedValueOnce({ available: true, role: "ORG_OWNER", adminCapabilities: ["adminDashboard"] });

    const rows = await fetchRows();
    expect(rows[0].capability.rsvp).toEqual({ mode: "individual", guestCounts: false, canRsvp: false });
  });

  it("HOA org → mode none, canRsvp false regardless of identity", async () => {
    findManyMembership.mockResolvedValueOnce([
      { organizationId: "org-hoa", organization: { id: "org-hoa", name: "Oak Ridge HOA", logoUrl: null, primaryVertical: "HOA" }, joinedAt: new Date() },
    ]);
    findManyOrgMember.mockResolvedValueOnce([{ id: "member-h", organizationId: "org-hoa", firstName: "Ryan", lastName: "Ott", membershipStatus: "active", isDelinquent: false }]);

    const rows = await fetchRows();
    expect(rows[0].capability.rsvp).toEqual({ mode: "none", guestCounts: false, canRsvp: false });
  });
});
