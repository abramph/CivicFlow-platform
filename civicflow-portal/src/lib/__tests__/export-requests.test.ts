import { beforeEach, describe, expect, it, vi } from "vitest";

const { requirePermission, getServerSession, audit, db } = vi.hoisted(() => ({
  requirePermission: vi.fn(),
  getServerSession: vi.fn(),
  audit: vi.fn(),
  db: { members: vi.fn(), count: vi.fn(), event: vi.fn(), meeting: vi.fn(), attendance: vi.fn() },
}));
vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/auth-guards", async (original) => ({ ...(await original<typeof import("@/lib/auth-guards")>()), requirePermission }));
vi.mock("@/lib/plan-gate", async (original) => ({ ...(await original<typeof import("@/lib/plan-gate")>()), requirePlanFeature: vi.fn() }));
vi.mock("@/lib/audit", () => ({ createAuditEvent: audit }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    orgSettings: { findUnique: async () => ({ timezone: "America/New_York" }) },
    organization: { findUnique: async () => ({ name: "Example" }) },
    orgMember: { count: db.count, findMany: db.members },
    event: { findFirst: db.event },
    meeting: { findFirst: db.meeting },
    attendanceRecord: { findMany: db.attendance },
  },
}));

import { ForbiddenError, UnauthenticatedError } from "@/lib/auth-guards";
import * as members from "@/app/api/members/export/route";
import * as eventAttendance from "@/app/api/events/[id]/attendance/export/route";
import * as meetingAttendance from "@/app/api/meetings/[id]/attendance/export/route";

const form = (fields: Record<string, string>) => new Request("https://portal.test/api/x", { method: "POST", body: new URLSearchParams(fields) });
const params = { params: Promise.resolve({ id: "e1" }) };
const exportMembers = (fields: Record<string, string> = { format: "csv" }) => members.POST(form(fields));
const attendance = [
  ["event", eventAttendance, db.event, { organizationId: "org-a", eventId: "e1" }],
  ["meeting", meetingAttendance, db.meeting, { organizationId: "org-a", meetingId: "e1" }],
] as const;
const exportAttendance = (route: unknown) => (route as { POST: (r: Request, p: typeof params) => Promise<Response> }).POST(form({}), params);

beforeEach(() => {
  vi.clearAllMocks();
  requirePermission.mockResolvedValue({ session: { userId: "u1", userEmail: "a@example.org" }, organizationId: "org-a", role: "ORG_OWNER", can: () => true });
  getServerSession.mockResolvedValue({ userId: "u2", userEmail: "m@example.org", organizationId: "org-a", role: "MEMBER" });
  db.count.mockResolvedValue(0);
  db.members.mockResolvedValue([]);
  db.event.mockResolvedValue({ id: "e1", title: "Dinner" });
  db.meeting.mockResolvedValue({ id: "e1", title: "Board" });
  db.attendance.mockResolvedValue([]);
  audit.mockResolvedValue({});
});

describe("exports happen only when somebody asks", () => {
  it.each([["members", members], ["event attendance", eventAttendance], ["meeting attendance", meetingAttendance]])("%s: nothing can be exported by loading an address", (_, route) => {
    expect(route).not.toHaveProperty("GET");
    expect(route).toHaveProperty("POST");
  });

  it("records a finished member export with who, where, what and the outcome", async () => {
    const response = await exportMembers({ format: "csv", city: "Dover" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org-a", actorUserId: "u1", actorEmail: "a@example.org", action: "export", entityType: "members_export", metadata: expect.objectContaining({ outcome: "completed", format: "csv", count: 0 }) }));
    expect(db.members.mock.calls[0][0].where).toMatchObject({ organizationId: "org-a" });
    expect(JSON.stringify(db.members.mock.calls[0][0].where)).toContain("Dover");
  });

  it("ignores an organization named in the request", async () => {
    await exportMembers({ format: "csv", organizationId: "org-b" });
    expect(JSON.stringify(db.members.mock.calls)).not.toContain("org-b");
    expect(audit.mock.calls[0][0].organizationId).toBe("org-a");
  });

  it("records a refusal, and reads no member", async () => {
    requirePermission.mockRejectedValue(new ForbiddenError("Permission denied"));
    expect((await exportMembers()).status).toBe(403);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org-a", actorUserId: "u2", action: "export.refused", entityType: "members_export", metadata: expect.objectContaining({ outcome: "refused" }) }));
    expect(db.members).not.toHaveBeenCalled();
  });

  it("answers 401 to a stranger and has nobody to record", async () => {
    requirePermission.mockRejectedValue(new UnauthenticatedError());
    getServerSession.mockResolvedValue(null);
    expect((await exportMembers()).status).toBe(401);
    expect(audit).not.toHaveBeenCalled();
  });

  it("does not call a failed export completed", async () => {
    db.members.mockRejectedValue(new Error("connection lost"));
    await exportMembers().catch(() => null);
    expect(audit.mock.calls.map(([entry]) => entry.metadata.outcome)).toEqual(["failed"]);
  });

  it("records an organization whose subscription has ended as refused", async () => {
    requirePermission.mockRejectedValue(Object.assign(new Error("Subscription required"), { status: 402 }));
    await exportMembers().catch(() => null);
    expect(audit.mock.calls.map(([entry]) => entry.action)).toEqual(["export.refused"]);
    expect(db.members).not.toHaveBeenCalled();
  });

  it("does not take an unreadable request for one without filters", async () => {
    const request = new Request("https://portal.test/api/x", { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
    expect((await members.POST(request)).status).toBe(400);
    expect(db.members).not.toHaveBeenCalled();
  });

  it("still says what went wrong when the entry can't be written either", async () => {
    requirePermission.mockRejectedValue(new ForbiddenError("Permission denied"));
    audit.mockRejectedValue(new Error("audit unavailable"));
    expect((await exportMembers()).status).toBe(403);
  });

  it("records an export that is too large as refused", async () => {
    db.count.mockResolvedValue(5001);
    expect((await exportMembers()).status).toBe(400);
    expect(audit.mock.calls.map(([entry]) => entry.metadata.outcome)).toEqual(["refused"]);
  });

  it("hands out no file it could not record", async () => {
    audit.mockRejectedValue(new Error("audit unavailable"));
    const response = await exportMembers().catch(() => null);
    expect(response?.status ?? 500).toBe(500);
  });

  it.each(attendance)("%s attendance: records the outcome and stays in the organization", async (source, route, find, where) => {
    expect((await exportAttendance(route)).status).toBe(200);
    expect(find).toHaveBeenCalledWith({ where: { id: "e1", organizationId: "org-a" } });
    expect(db.attendance.mock.calls[0][0].where).toEqual(where);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ entityType: "meeting_attendance", entityId: "e1", metadata: expect.objectContaining({ outcome: "completed", source }) }));
  });

  it.each(attendance)("%s attendance: refuses and records somebody without permission", async (_, route) => {
    requirePermission.mockRejectedValue(new ForbiddenError("Permission denied"));
    expect((await exportAttendance(route)).status).toBe(403);
    expect(db.attendance).not.toHaveBeenCalled();
    expect(audit.mock.calls.map(([entry]) => entry.metadata.outcome)).toEqual(["refused"]);
  });

  it.each(attendance)("%s attendance: another organization's record does not exist", async (_, route, find) => {
    find.mockResolvedValue(null);
    expect((await exportAttendance(route)).status).toBe(404);
    expect(db.attendance).not.toHaveBeenCalled();
  });
});
