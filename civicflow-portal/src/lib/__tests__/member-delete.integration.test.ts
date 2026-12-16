import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient, type OrgRole } from "@prisma/client";

/** Runs only against a disposable database, like the other integration tests. */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.MEMBER_DELETE_RUN_DB_INTEGRATION_TEST === "1";

const { getServerSession } = vi.hoisted(() => ({ getServerSession: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/authOptions", () => ({ authOptions: {} }));

describe.skipIf(!RUN)("deleting a member, with a database", () => {
  const prisma = new PrismaClient();
  const tag = `del-${Date.now()}`;
  let orgA = "";
  let orgB = "";
  let userId = "";

  beforeAll(async () => {
    userId = (await prisma.user.create({ data: { email: `${tag}@x.example`, passwordHash: "x" } })).id;
    for (const name of ["a", "b"]) {
      const org = await prisma.organization.create({ data: { name: `${tag}-${name}`, slug: `${tag}-${name}`, trialEndsAt: new Date(Date.now() + 864e5) } });
      if (name === "a") orgA = org.id;
      else orgB = org.id;
    }
  });
  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: { in: [orgA, orgB] } } });
    await prisma.user.delete({ where: { id: userId } });
    await prisma.$disconnect();
  });

  const member = (organizationId = orgA) => prisma.orgMember.create({ data: { organizationId, firstName: "Pat", lastName: "Doe" } });
  async function remove(id: string, role: OrgRole = "ORG_OWNER") {
    getServerSession.mockResolvedValue({ userId, userEmail: "u@x.example", organizationId: orgA, role });
    const { DELETE } = await import("@/app/api/members/[id]/route");
    const request = new Request("https://portal.test/", { method: "DELETE", body: JSON.stringify({ confirmMemberId: id }) });
    return (await DELETE(request, { params: Promise.resolve({ id }) })).status;
  }
  const exists = async (id: string) => (await prisma.orgMember.count({ where: { id } })) === 1;

  it("deletes an entry made by mistake, with an audit record", async () => {
    const { id } = await member();
    expect(await remove(id)).toBe(200);
    expect(await exists(id)).toBe(false);
    expect(await prisma.auditEvent.count({ where: { organizationId: orgA, resourceId: id, action: "delete" } })).toBe(1);
  });

  it("keeps members who have paid or attended, and what they did", async () => {
    const paid = await member();
    await prisma.duesPayment.create({ data: { organizationId: orgA, memberId: paid.id, amount: 5, method: "CASH", paymentDate: new Date() } });
    const attended = await member();
    await prisma.attendanceRecord.create({ data: { organizationId: orgA, memberId: attended.id, meetingDate: new Date(), attendanceStatus: "PRESENT" } });
    const withFile = await member();
    await prisma.attachment.create({
      data: { organizationId: orgA, entityType: "MEMBER", entityId: withFile.id, fileName: "a.pdf", contentType: "application/pdf", byteSize: 1, objectKey: `${tag}.pdf` },
    });
    for (const { id } of [paid, attended, withFile]) {
      expect(await remove(id)).toBe(409);
      expect(await exists(id)).toBe(true);
    }
    expect(await prisma.duesPayment.count({ where: { memberId: paid.id } })).toBe(1);
  });

  it("doesn't reach another organization, or obey lower roles", async () => {
    const theirs = await member(orgB);
    expect(await remove(theirs.id)).toBe(404);
    const ours = await member();
    for (const role of ["ORG_ADMIN", "FINANCE", "STAFF", "READ_ONLY", "MEMBER"] as const) expect(await remove(ours.id, role)).toBe(403);
    await prisma.orgRolePermissionSet.create({ data: { organizationId: orgA, role: "STAFF", permissions: ["members:write", "members:delete"] } });
    expect(await remove(ours.id, "STAFF")).toBe(403);
    await prisma.orgRolePermissionSet.create({ data: { organizationId: orgA, role: "ORG_ADMIN", permissions: ["members:delete"] } });
    expect(await remove(ours.id, "ORG_ADMIN")).toBe(200);
    expect(await exists(theirs.id)).toBe(true);
  });
});
