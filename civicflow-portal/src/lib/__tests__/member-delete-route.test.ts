import { beforeEach, describe, expect, it, vi } from "vitest";

const { getServerSession, getEffectivePermissions, db } = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  getEffectivePermissions: vi.fn(),
  db: {
    orgMember: { findFirst: vi.fn(), delete: vi.fn() },
    auditEvent: { create: vi.fn() },
    pendingPayment: { count: vi.fn() },
    organizationMemberStripeCustomer: { count: vi.fn() },
    attachment: { count: vi.fn() },
  },
}));
vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/authOptions", () => ({ authOptions: {} }));
vi.mock("@/lib/role-permissions", async (original) => ({ ...(await original<object>()), getEffectivePermissions }));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
vi.mock("@/lib/prisma", () => ({ prisma: { ...db, $transaction: (work: (tx: typeof db) => unknown) => work(db) } }));
vi.mock("@/lib/subscription-gate", async (original) => ({ ...(await original<object>()), assertOrganizationAccess: async () => {} }));

import { DELETE } from "@/app/api/members/[id]/route";
import { permissionsFor, type Role } from "@/lib/rbac";

function remove(role: Role | null, { body = { confirmMemberId: "m1" } as unknown, extra = [] as string[] } = {}) {
  getServerSession.mockResolvedValue(role ? { userId: "u1", userEmail: "u@x.example", organizationId: "org-a", role } : null);
  getEffectivePermissions.mockResolvedValue([...(role ? permissionsFor(role) : []), ...extra]);
  const request = new Request("https://portal.test/api/members/m1", { method: "DELETE", body: JSON.stringify(body) });
  return DELETE(request, { params: Promise.resolve({ id: "m1" }) });
}

describe("DELETE /api/members/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const table of [db.pendingPayment, db.organizationMemberStripeCustomer, db.attachment]) table.count.mockResolvedValue(0);
    db.orgMember.findFirst.mockResolvedValue({ id: "m1", email: "pat@x.example", userId: null, _count: { duesPayments: 0, timelineEvents: 2 } });
  });

  it("is refused for every role below administrator, also when an owner gave that role the permission", async () => {
    expect((await remove(null)).status).toBe(401);
    for (const role of ["MEMBER", "READ_ONLY", "STAFF", "FINANCE"] as const) {
      expect((await remove(role)).status, role).toBe(403);
      expect((await remove(role, { extra: ["members:delete"] })).status, `${role} with permission`).toBe(403);
    }
    expect(db.orgMember.delete).not.toHaveBeenCalled();
  });

  it("is refused for administrators until the owner gives them the permission", async () => {
    expect((await remove("ORG_ADMIN")).status).toBe(403);
    expect((await remove("ORG_ADMIN", { extra: ["members:delete"] })).status).toBe(200);
  });

  it("needs the member's ID as confirmation", async () => {
    for (const body of [{}, { confirmMemberId: "m2" }, { confirmMemberId: true }, null]) {
      expect((await remove("ORG_OWNER", { body })).status).toBe(400);
    }
    expect(db.orgMember.delete).not.toHaveBeenCalled();
  });

  it("only looks in the caller's organization", async () => {
    db.orgMember.findFirst.mockResolvedValue(null);
    expect((await remove("ORG_OWNER")).status).toBe(404);
    expect(db.orgMember.findFirst.mock.calls[0][0].where).toEqual({ id: "m1", organizationId: "org-a" });
  });

  it("keeps members with records or an account", async () => {
    for (const member of [{ _count: { duesPayments: 1 } }, { _count: { attendanceRecords: 1 } }, { _count: { somethingNew: 1 } }, { _count: {}, userId: "u9" }]) {
      db.orgMember.findFirst.mockResolvedValue({ id: "m1", email: null, userId: null, ...member });
      expect((await remove("ORG_OWNER")).status).toBe(409);
    }
    expect(db.orgMember.delete).not.toHaveBeenCalled();
  });

  it("keeps members with a payment under way, a saved payment method or a file", async () => {
    for (const table of [db.pendingPayment, db.organizationMemberStripeCustomer, db.attachment]) {
      table.count.mockResolvedValueOnce(1);
      expect((await remove("ORG_OWNER")).status).toBe(409);
    }
    expect(db.orgMember.delete).not.toHaveBeenCalled();
  });

  it("records who deleted an entry that has no history", async () => {
    expect((await remove("ORG_OWNER")).status).toBe(200);
    expect(db.orgMember.delete).toHaveBeenCalledWith({ where: { id: "m1" } });
    expect(db.auditEvent.create.mock.calls[0][0].data).toMatchObject({ action: "delete", resource: "member", resourceId: "m1", actorId: "u1" });
  });
});
