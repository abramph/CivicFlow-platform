import { beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSIONS, permissionsFor, type Permission, type Role } from "@/lib/rbac";

/**
 * Internal case content (isPrivate notes, status-history notes, case
 * documents) is readable only with union:cases:notes:internal. A role that
 * only holds union:cases:read (READ_ONLY by default) still sees the case,
 * but never the internal file. Officers/stewards keep full access.
 * Fictional fixture data only.
 */

// The viewer for each test: a role plus optional org-level overrides
// (stand-in for OrgRolePermissionSet, resolved server-side).
let viewer: { role: Role; permissions: Permission[] } = { role: "READ_ONLY", permissions: permissionsFor("READ_ONLY") };
function setViewer(role: Role, permissions: Permission[] = permissionsFor(role)) {
  viewer = { role, permissions };
}

vi.mock("@/lib/auth-guards", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth-guards")>();
  return {
    ...actual,
    requireOrganization: async () => ({ organizationId: "org-fict", role: viewer.role, session: { userId: "user-fict" }, can: (p: Permission) => viewer.permissions.includes(p) }),
    requirePermission: async (permission: Permission) => {
      if (!viewer.permissions.includes(permission)) throw new actual.ForbiddenError();
      return {
        organizationId: "org-fict",
        role: viewer.role,
        session: { userId: "user-fict" },
        can: (p: Permission) => viewer.permissions.includes(p),
      };
    },
  };
});

const findUniqueOrganization = vi.fn();
const findFirstUnionCase = vi.fn();
const findFirstAttachment = vi.fn();
const findManyAttachment = vi.fn();
const updateAttachment = vi.fn(async (..._a: unknown[]) => ({ id: "att-fict", fileName: "fictional.pdf" }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    organization: { findUnique: (...a: unknown[]) => findUniqueOrganization(...a) },
    unionCase: { findFirst: (...a: unknown[]) => findFirstUnionCase(...a) },
    attachment: {
      findFirst: (...a: unknown[]) => findFirstAttachment(...a),
      findMany: (...a: unknown[]) => findManyAttachment(...a),
      update: (...a: unknown[]) => updateAttachment(...a),
    },
  },
}));

vi.mock("@/lib/storage", () => ({
  getSignedObjectUrl: vi.fn(async () => "https://storage.invalid/signed"),
  buildSafeObjectKey: vi.fn(),
  uploadBufferToSpaces: vi.fn(),
}));
vi.mock("@/lib/audit", () => ({ createAuditEvent: vi.fn() }));

const PRIVATE_NOTE = "FICTIONAL-INTERNAL-steward strategy note";
const PUBLIC_NOTE = "FICTIONAL-PUBLIC-update for the member";
const STATUS_NOTE = "FICTIONAL-INTERNAL-status reason";

function fixtureCase() {
  return {
    id: "case-fict",
    organizationId: "org-fict",
    caseNumber: 7,
    title: "Fictional case",
    member: null,
    assignedTo: null,
    comments: [
      { id: "c1", body: PRIVATE_NOTE, isPrivate: true, createdAt: new Date("2026-01-02") },
      { id: "c2", body: PUBLIC_NOTE, isPrivate: false, createdAt: new Date("2026-01-01") },
    ],
    statusHistory: [{ id: "h1", fromStatus: "NEW", toStatus: "TRIAGE", notes: STATUS_NOTE, createdAt: new Date("2026-01-01") }],
    contractReferences: [],
    deadlines: [],
  };
}

// Mimics the database honoring the comments `where` filter.
findFirstUnionCase.mockImplementation(async (args: { include?: { comments?: { where?: { isPrivate?: boolean } } } }) => {
  const row = fixtureCase();
  const where = args?.include?.comments?.where;
  if (where && where.isPrivate === false) row.comments = row.comments.filter((c) => !c.isPrivate);
  return row;
});

beforeEach(() => {
  findUniqueOrganization.mockReset();
  findUniqueOrganization.mockResolvedValue({ primaryVertical: "UNION", status: "active" });
  findFirstAttachment.mockReset();
  findManyAttachment.mockReset();
  setViewer("READ_ONLY");
});

describe("default role permissions", () => {
  it("READ_ONLY can read cases but not internal content; STAFF and ORG_ADMIN can", async () => {
    const { canReadUnionCaseInternal } = await import("../cases-guard");
    const canFor = (role: Role) => (p: Permission) => permissionsFor(role).includes(p);

    expect(permissionsFor("READ_ONLY")).toContain(PERMISSIONS.UNION_CASES_READ);
    expect(canReadUnionCaseInternal(canFor("READ_ONLY"))).toBe(false);
    expect(canReadUnionCaseInternal(canFor("STAFF"))).toBe(true);
    expect(canReadUnionCaseInternal(canFor("ORG_ADMIN"))).toBe(true);
    expect(canReadUnionCaseInternal(canFor("ORG_OWNER"))).toBe(true);
  });

  it("case documents need the internal-content permission, not case read alone", async () => {
    const { attachmentPermission } = await import("@/lib/attachments");
    expect(attachmentPermission("UNION_CASE", "read")).toBe(PERMISSIONS.UNION_CASES_NOTES_INTERNAL);
    expect(attachmentPermission("UNION_CASE", "write")).toBe(PERMISSIONS.UNION_CASES_MANAGE);
  });
});

describe("getUnionCaseDetail", () => {
  it("without internal access: no private comments (filtered in the query) and no status-history notes", async () => {
    const { getUnionCaseDetail } = await import("../cases");
    const result = await getUnionCaseDetail("org-fict", "case-fict", { includeInternal: false });

    const call = findFirstUnionCase.mock.calls.at(-1)![0] as { where: unknown; include: { comments: { where?: unknown } } };
    expect(call.where).toEqual({ id: "case-fict", organizationId: "org-fict" });
    expect(call.include.comments.where).toEqual({ isPrivate: false });
    expect(JSON.stringify(result)).not.toContain("FICTIONAL-INTERNAL");
    expect(result.comments.map((c) => c.body)).toEqual([PUBLIC_NOTE]);
    expect(result.statusHistory[0].notes).toBeNull();
  });

  it("with internal access: everything is returned", async () => {
    const { getUnionCaseDetail } = await import("../cases");
    const result = await getUnionCaseDetail("org-fict", "case-fict", { includeInternal: true });

    expect(result.comments.map((c) => c.body)).toEqual([PRIVATE_NOTE, PUBLIC_NOTE]);
    expect(result.statusHistory[0].notes).toBe(STATUS_NOTE);
  });
});

describe("GET /api/union/cases/[caseId]", () => {
  async function callDetail() {
    const { GET } = await import("@/app/api/union/cases/[caseId]/route");
    return GET(new Request("http://localhost/api/union/cases/case-fict"), { params: Promise.resolve({ caseId: "case-fict" }) });
  }

  it("READ_ONLY gets the case without internal notes or status-history notes", async () => {
    setViewer("READ_ONLY");
    const res = await callDetail();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain(PUBLIC_NOTE);
    expect(text).not.toContain("FICTIONAL-INTERNAL");
  });

  it("a custom role holding only union:cases:read is treated like READ_ONLY", async () => {
    setViewer("STAFF", [PERMISSIONS.UNION_CASES_READ]);
    const text = await (await callDetail()).text();
    expect(text).not.toContain("FICTIONAL-INTERNAL");
  });

  it("an officer (STAFF defaults) still gets internal notes and status-history notes", async () => {
    setViewer("STAFF");
    const text = await (await callDetail()).text();
    expect(text).toContain(PRIVATE_NOTE);
    expect(text).toContain(STATUS_NOTE);
  });

  it("ORG_ADMIN still gets internal notes", async () => {
    setViewer("ORG_ADMIN");
    const text = await (await callDetail()).text();
    expect(text).toContain(PRIVATE_NOTE);
  });
});

describe("case documents through the attachment API", () => {
  const attachmentRow = { organizationId: "org-fict", entityType: "UNION_CASE", entityId: "case-fict", objectKey: "attachments/org-fict/union_case/case-fict/x.pdf" };

  async function list() {
    const { GET } = await import("@/app/api/attachments/route");
    return GET(new Request("http://localhost/api/attachments?entityType=UNION_CASE&entityId=case-fict"));
  }
  async function download() {
    const { GET } = await import("@/app/api/attachments/[id]/download/route");
    return GET(new Request("http://localhost/api/attachments/att-fict/download"), { params: Promise.resolve({ id: "att-fict" }) });
  }

  it("READ_ONLY is refused the case document list and never reaches the query", async () => {
    setViewer("READ_ONLY");
    const res = await list();
    expect(res.status).toBe(403);
    expect(findManyAttachment).not.toHaveBeenCalled();
  });

  it("READ_ONLY is refused a case document download (no signed URL)", async () => {
    setViewer("READ_ONLY");
    findFirstAttachment.mockResolvedValueOnce(attachmentRow);
    const res = await download();
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
  });

  it("an officer (STAFF defaults) can list and download case documents", async () => {
    setViewer("STAFF");
    findManyAttachment.mockResolvedValueOnce([{ id: "att-fict" }]);
    const listRes = await list();
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({ ok: true, data: [{ id: "att-fict" }] });

    findFirstAttachment.mockResolvedValueOnce(attachmentRow);
    const dlRes = await download();
    expect(dlRes.status).toBe(307);
    expect(dlRes.headers.get("location")).toBe("https://storage.invalid/signed");
  });
});

describe("changing or removing a case document needs the permission to read it", () => {
  const attachmentRow = { id: "att-fict", organizationId: "org-fict", entityType: "UNION_CASE", entityId: "case-fict", objectKey: "attachments/org-fict/union_case/case-fict/x.pdf", fileName: "fictional.pdf" };
  // A custom role that may manage cases but not read internal content.
  const managerWithoutInternal = (): Permission[] =>
    [...permissionsFor("STAFF").filter((p) => p !== PERMISSIONS.UNION_CASES_NOTES_INTERNAL), PERMISSIONS.UNION_CASES_MANAGE];

  it("PATCH is refused as not found and changes nothing", async () => {
    setViewer("STAFF", managerWithoutInternal());
    findFirstAttachment.mockResolvedValueOnce(attachmentRow);
    const { PATCH } = await import("@/app/api/attachments/[id]/route");
    const res = await PATCH(
      new Request("http://localhost/api/attachments/att-fict", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ memberVisible: true }) }),
      { params: Promise.resolve({ id: "att-fict" }) }
    );
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).not.toContain("fictional.pdf");
    expect(updateAttachment).not.toHaveBeenCalled();
  });

  it("DELETE is refused as not found and changes nothing", async () => {
    setViewer("STAFF", managerWithoutInternal());
    findFirstAttachment.mockResolvedValueOnce(attachmentRow);
    const { DELETE } = await import("@/app/api/attachments/[id]/route");
    const res = await DELETE(new Request("http://localhost/api/attachments/att-fict", { method: "DELETE" }), { params: Promise.resolve({ id: "att-fict" }) });
    expect(res.status).toBe(404);
    expect(updateAttachment).not.toHaveBeenCalled();
  });
});
