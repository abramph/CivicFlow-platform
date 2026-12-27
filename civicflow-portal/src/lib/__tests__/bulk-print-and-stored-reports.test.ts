import { existsSync, readFileSync } from "node:fs";
import ExcelJS from "exceljs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requirePermission, volunteerAccess, superAdmin, getServerSession, audit, db } = vi.hoisted(() => ({
  requirePermission: vi.fn(),
  volunteerAccess: vi.fn(),
  superAdmin: vi.fn(),
  getServerSession: vi.fn(),
  audit: vi.fn(),
  db: { attendance: vi.fn(), members: vi.fn(), count: vi.fn(), attachment: vi.fn(), exportRow: vi.fn(), exportRows: vi.fn(), charges: vi.fn(), payments: vi.fn(), messages: vi.fn(), edits: vi.fn() },
}));
vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("next/navigation", async (original) => ({ ...(await original<typeof import("next/navigation")>()), redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); } }));
vi.mock("@/lib/auth-guards", async (original) => ({ ...(await original<typeof import("@/lib/auth-guards")>()), requirePermission, requireOrganization: async () => { const signedIn = await getServerSession(); if (!signedIn) throw new UnauthenticatedError(); return { session: signedIn, organizationId: "org-a", role: signedIn.role, can: signedIn.can }; }, requireSuperAdmin: superAdmin }));
vi.mock("@/lib/labs/pta/volunteer-hours/guard", () => ({ requireVolunteerHoursAccess: volunteerAccess }));
vi.mock("@/lib/platform-operations/data-health", () => ({ getDataHealthFindings: async () => [] }));
vi.mock("@/lib/storage", async (original) => ({ ...(await original<typeof import("@/lib/storage")>()), getSignedObjectUrl: async () => "https://files.test/signed" }));
vi.mock("@/lib/audit", () => ({ createAuditEvent: audit }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    orgSettings: { findUnique: async () => ({ timezone: "America/New_York" }) },
    organization: { findUnique: async () => ({ name: "Example <b>Club</b>" }) },
    orgMember: { count: db.count, findMany: db.members },
    attendanceRecord: { findMany: db.attendance },
    event: { findFirst: async () => ({ id: "e1", title: "Dinner" }) },
    meeting: { findFirst: async () => ({ id: "e1", title: "Board" }) },
    attachment: { findFirst: db.attachment },
    auditEvent: { findMany: db.edits },
    duesCharge: { findMany: db.charges },
    duesPayment: { findMany: db.payments },
    communicationLog: { findMany: db.messages },
    reportExport: { findFirst: db.exportRow, findMany: db.exportRows },
  },
}));

import { ForbiddenError, UnauthenticatedError } from "@/lib/auth-guards";
import { canDo, type Permission, type Role } from "@/lib/rbac";
import * as attachmentDownload from "@/app/api/attachments/[id]/download/route";
import * as attachment from "@/app/api/attachments/[id]/route";
import * as attachments from "@/app/api/attachments/route";
import * as reports from "@/app/api/reports/route";
import * as auditLogs from "@/app/api/audit-logs/route";
import * as dataHealth from "@/app/api/admin/data-health/export/route";
import * as volunteerExports from "@/app/api/labs/pta/volunteer-hours/periods/[periodId]/reports/exports/route";
import * as volunteerDownload from "@/app/api/labs/pta/volunteer-hours/periods/[periodId]/reports/exports/[exportId]/download/route";
import * as memberExport from "@/app/api/members/export/route";
import * as reportMail from "@/app/api/reports/send/route";
import * as campaigns from "@/app/api/communications/campaigns/route";
import * as reportFile from "@/app/api/reports/export/route";
import * as duesCharges from "@/app/api/dues/charges/route";
import * as duesPayments from "@/app/api/dues/payments/route";
import * as messages from "@/app/api/communications/route";
import * as memberList from "@/app/api/members/route";
import * as attendanceList from "@/app/api/attendance/route";
import * as eventAttendance from "@/app/api/events/[id]/attendance/route";
import * as meetingAttendance from "@/app/api/meetings/[id]/attendance/route";
import * as eventAttendanceFile from "@/app/api/events/[id]/attendance/export/route";
import * as meetingAttendanceFile from "@/app/api/meetings/[id]/attendance/export/route";
import { allowedReportFilters, canSeeReport, choosesByPersonalDetails, withoutAgeAndGender } from "@/lib/reports/report-access";
import type { ReportData } from "@/lib/reports/report-builder";
import MembersPrintPage from "@/app/members/print/page";

const member = {
  id: "m1", firstName: "Ann", lastName: "<script>alert(1)</script>", preferredName: null, membershipStatus: "active", membershipCategory: { name: "Regular" },
  dateOfBirth: new Date("1961-03-07T00:00:00Z"), gender: "Nonbinary", createdAt: new Date("2026-01-01T00:00:00Z"), email: "ann@example.org", phone: "555", city: "Dover", state: "DE", zipCode: "19901", joinDate: null, isDelinquent: true,
  duesCharges: [{ amountDue: 40, amountPaid: 0, adjustments: [] }],
};
const session = { userId: "u1", userEmail: "a@example.org", organizationId: "org-a" };
/** Behaves like the real check, with the standard permissions of a role. */
function asRole(role: Role, without: Permission[] = []) {
  const can = (permission: Permission) => canDo(role, permission) && !without.includes(permission);
  const check = async (permission: Permission) => {
    if (!can(permission)) throw new ForbiddenError("Permission denied");
    return { session: { ...session, role }, organizationId: "org-a", role, can };
  };
  requirePermission.mockImplementation(check);
  volunteerAccess.mockImplementation(check);
  getServerSession.mockResolvedValue({ ...session, role, can });
}
const printRoute = async () => {
  const file = "/src/app/api/members/print/route.ts";
  if (!existsSync(`${process.cwd()}${file}`)) throw new Error("there is no audited print address");
  return (await import("@/app/api/members/print/route")) as Record<string, unknown> & { POST: (request: Request) => Promise<Response> };
};
const print = async (fields: Record<string, string> = {}) => (await printRoute()).POST(new Request("https://portal.test/api/members/print", { method: "POST", body: new URLSearchParams(fields) }));
const actions = () => audit.mock.calls.map(([entry]) => entry.action);

beforeEach(() => {
  vi.clearAllMocks();
  asRole("ORG_ADMIN");
  superAdmin.mockResolvedValue({ session });
  audit.mockResolvedValue({});
  db.count.mockResolvedValue(1);
  db.members.mockResolvedValue([member]);
  db.exportRows.mockResolvedValue([]);
  db.attendance.mockResolvedValue([]);
});

describe("the printable member list", () => {
  it.each(["READ_ONLY", "STAFF", "MEMBER"] as const)("%s can't get it, and the refusal is recorded", async (role) => {
    asRole(role);
    expect((await print()).status).toBe(403);
    expect(db.members).not.toHaveBeenCalled();
    expect(actions()).toEqual(["print_view.refused"]);
  });

  it.each(["ORG_OWNER", "ORG_ADMIN", "FINANCE"] as const)("%s still can", async (role) => {
    asRole(role);
    const response = await print({ city: "Dover" });
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(html).toContain("ann@example.org");
    expect(html).toContain("$40.00");
    expect(JSON.stringify(db.members.mock.calls[0][0].where)).toContain("Dover");
    expect(db.members.mock.calls[0][0].where).toMatchObject({ organizationId: "org-a" });
  });

  it("neither it nor the file goes to somebody who may export reports but not see members", async () => {
    asRole("FINANCE", ["members:read"]);
    expect((await print()).status).toBe(403);
    expect((await memberExport.POST(new Request("https://portal.test/x", { method: "POST", body: new URLSearchParams({ format: "csv" }) }))).status).toBe(403);
    expect(db.members).not.toHaveBeenCalled();
    expect(actions()).toEqual(["print_view.refused", "export.refused"]);
  });

  it("is recorded as a list made for printing, never as printed", async () => {
    await print();
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org-a", actorUserId: "u1", action: "print_view", entityType: "members_print_view", metadata: expect.objectContaining({ outcome: "completed", count: 1, printed: "unknown" }) }));
  });

  it("can't be had by loading an address, neither the new nor the old one", async () => {
    expect(await printRoute()).not.toHaveProperty("GET");
    await expect(MembersPrintPage({ searchParams: Promise.resolve({ city: "Dover" }) })).rejects.toThrow("REDIRECT /members?city=Dover");
    expect(db.members).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("answers 401 to a stranger", async () => {
    requirePermission.mockRejectedValue(new UnauthenticatedError());
    getServerSession.mockResolvedValue(null);
    expect((await print()).status).toBe(401);
  });

  it("ignores an organization named in the request", async () => {
    await print({ organizationId: "org-b" });
    expect(JSON.stringify(db.members.mock.calls)).not.toContain("org-b");
  });

  it("shows names as text, never as markup", async () => {
    const html = await (await print({ city: '"><img src=x>' })).text();
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>Club");
  });

  it("keeps the network in front of the app from hiding the e-mail addresses", async () => {
    asRole("ORG_ADMIN");
    db.members.mockResolvedValue([{ ...member, lastName: "<!--/email_off-->" }]);
    const html = await (await print()).text();
    expect(html.match(/<!--email_off-->([\s\S]*)<!--\/email_off-->/)?.[1]).toContain("ann@example.org");
    expect(html.split("<!--/email_off-->")).toHaveLength(2);
  });

  it("leaves the amounts out for somebody who may export but not see dues", async () => {
    asRole("ORG_ADMIN", ["dues:read"]);
    const html = await (await print()).text();
    expect(html).toContain("ann@example.org");
    expect(html).not.toContain("$40.00");
    expect(html).not.toContain("Outstanding");
  });

  it("says so when the list is cut off", async () => {
    db.count.mockResolvedValue(5001);
    expect(await (await print()).text()).toContain("first 5000 of 5001");
  });

  it("is not shown when it can't be recorded", async () => {
    audit.mockRejectedValue(new Error("audit unavailable"));
    expect((await print().catch(() => null))?.status ?? 500).toBe(500);
  });
});

describe("report files made earlier", () => {
  const params = { params: Promise.resolve({ id: "a1" }) };
  const volunteerParams = { params: Promise.resolve({ periodId: "p1", exportId: "e1" }) };
  const stored = (reportType: string, filters = {}) => ({ id: "e1", organizationId: "org-a", reportType, filters, status: "COMPLETED", fileUrl: "k", expiresAt: null, createdByUserId: "u1" });
  const download = () => attachmentDownload.GET(new Request("https://portal.test/x"), params);
  const volunteer = () => volunteerDownload.GET(new Request("https://portal.test/x"), volunteerParams);
  beforeEach(() => {
    db.attachment.mockResolvedValue({ organizationId: "org-a", entityType: "REPORT_EXPORT", entityId: "e1", objectKey: "k" });
    db.exportRow.mockResolvedValue(stored("CONTRIBUTIONS"));
  });

  it.each(["READ_ONLY", "STAFF"] as const)("%s can't download one", async (role) => {
    asRole(role);
    expect((await download()).status).toBe(403);
  });

  it("an administrator can, and it is recorded", async () => {
    expect((await download()).status).toBe(307);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "report_export.downloaded", entityId: "e1", metadata: expect.objectContaining({ reportType: "CONTRIBUTIONS" }) }));
  });

  it("volunteer reports go only through their own address, with its finer checks", async () => {
    db.exportRow.mockResolvedValue(stored("PTA_VOLUNTEER_FINANCIAL"));
    expect((await download()).status).toBe(404);
  });

  it("another organization's file does not exist", async () => {
    db.attachment.mockResolvedValue({ organizationId: "org-b", entityType: "REPORT_EXPORT", entityId: "e1", objectKey: "k" });
    expect((await download()).status).toBe(404);
    expect(audit).not.toHaveBeenCalled();
  });

  it("answers 401 to a stranger, for a file that exists as for one that doesn't, without looking", async () => {
    getServerSession.mockResolvedValue(null);
    expect((await download()).status).toBe(401);
    db.attachment.mockResolvedValue(null);
    expect((await download()).status).toBe(401);
    expect((await volunteer()).status).toBe(401);
    expect(db.attachment).not.toHaveBeenCalled();
    expect(db.exportRow).not.toHaveBeenCalled();
  });

  it.each([
    ["MEMBERS", "members:read"], ["DUES", "dues:read"], ["CONTRIBUTIONS", "contributions:read"], ["CAMPAIGNS", "contributions:read"], ["EXPENDITURES", "expenditures:read"],
  ] as const)("%s needs %s as the live report does; being allowed to export is not enough, and the refusal is recorded", async (type, permission) => {
    db.exportRow.mockResolvedValue(stored(type));
    asRole("FINANCE");
    expect((await download()).status).toBe(307);
    audit.mockClear();
    asRole("FINANCE", [permission]);
    expect((await download()).status).toBe(403);
    expect(audit.mock.calls).toEqual([[expect.objectContaining({ organizationId: "org-a", actorUserId: "u1", action: "report_export.download_refused", entityId: "e1", metadata: { reportType: type } })]]);
  });

  it("a type nobody has decided about stays closed", async () => {
    db.exportRow.mockResolvedValue(stored("SOMETHING_NEW"));
    asRole("FINANCE", ["expenditures:read"]);
    expect((await download()).status).toBe(403);
  });

  it("a staff role that was given the export permission gets no financial file, neither made now nor earlier, and can't order one", async () => {
    asRole("STAFF");
    const can = (p: Permission) => canDo("STAFF", p) || ["reports:export", "contributions:read", "dues:read", "expenditures:read"].includes(p);
    requirePermission.mockImplementation(async () => ({ session: { ...session, role: "STAFF" }, organizationId: "org-a", role: "STAFF", can }));
    getServerSession.mockResolvedValue({ ...session, role: "STAFF", can });
    expect((await download()).status).toBe(403);
    expect((await reportFile.GET(new Request("https://portal.test/x?reportType=CONTRIBUTIONS&format=csv"))).status).toBe(403);
    process.env.CIVICFLOW_USE_MEMORY_RATE_LIMITER = "1";
    expect((await reports.POST(new Request("https://portal.test/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reportType: "CONTRIBUTIONS" }) }))).status).toBe(403);
    db.exportRow.mockResolvedValue(stored("MEMBERS"));
    expect((await download()).status).toBe(307);
  });

  it("the attachment address neither lists, changes nor removes a file its reader may not open", async () => {
    asRole("FINANCE", ["contributions:read"]);
    const list = await attachments.GET(new Request("https://portal.test/x?entityType=REPORT_EXPORT&entityId=e1"));
    const change = await attachment.PATCH(new Request("https://portal.test/x", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ memberVisible: true }) }), params);
    const remove = await attachment.DELETE(new Request("https://portal.test/x"), params);
    expect([list.status, change.status, remove.status]).toEqual([404, 404, 404]);
    expect(actions()).toEqual(["report_export.list_refused", "report_export.change_refused", "report_export.delete_refused"]);
  });

  it("somebody who lost the export permission itself is refused, and that is recorded too", async () => {
    asRole("FINANCE", ["reports:export"]);
    expect((await download()).status).toBe(403);
    expect(actions()).toEqual(["report_export.download_refused"]);
  });

  it("changing or removing a file without being signed in answers 401", async () => {
    getServerSession.mockResolvedValue(null);
    const change = await attachment.PATCH(new Request("https://portal.test/x", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ memberVisible: true }) }), params);
    expect([change.status, (await attachment.DELETE(new Request("https://portal.test/x"), params)).status]).toEqual([401, 401]);
    expect(db.attachment).not.toHaveBeenCalled();
  });

  it("the list shows only what a person may see", async () => {
    asRole("FINANCE", ["members:read"]);
    db.exportRows.mockResolvedValue([{ reportType: "MEMBERS" }, { reportType: "DUES" }, { reportType: "PTA_VOLUNTEER_FINANCIAL" }]);
    expect((await reports.GET(new Request("https://portal.test/api/reports"))).status).toBe(200);
    expect(db.exportRows.mock.calls[1][0].where).toEqual({ organizationId: "org-a", reportType: { in: ["DUES", "PTA_VOLUNTEER_FINANCIAL"] } });
    expect(readFileSync(`${process.cwd()}/src/app/reports/page.tsx`, "utf8")).toContain("where: { organizationId, reportType: { in: listed } }");
  });

  it("other files, such as a receipt, stay as they were", async () => {
    asRole("READ_ONLY");
    db.attachment.mockResolvedValue({ organizationId: "org-a", entityType: "RECEIPT", entityId: "r1", objectKey: "k" });
    expect((await download()).status).toBe(307);
  });

  it("read-only staff can't download or list a volunteer report file; staff who may export can", async () => {
    db.exportRow.mockResolvedValue(stored("PTA_VOLUNTEER_INDIVIDUAL"));
    asRole("READ_ONLY");
    expect((await volunteer()).status).toBe(403);
    await volunteerExports.GET(new Request("https://portal.test/x"), { params: Promise.resolve({ periodId: "p1" }) });
    expect(db.exportRows.mock.calls[0][0].where.reportType.in).toEqual([]);
    asRole("STAFF");
    expect((await volunteer()).status).toBe(307);
    expect(actions()).toEqual(["report_export.download_refused", "report_export.downloaded"]);
  });

  it("staff can't download a volunteer report with amounts", async () => {
    asRole("STAFF");
    db.exportRow.mockResolvedValue(stored("PTA_VOLUNTEER_FAMILY_SUMMARY", { _includeFinancialsAtEnqueue: true }));
    expect((await volunteer()).status).toBe(403);
  });
});

describe("other bulk answers", () => {
  it.each(["READ_ONLY", "STAFF"] as const)("%s can't read whole records from the report address", async (role) => {
    asRole(role);
    expect((await reports.GET(new Request("https://portal.test/api/reports?reportType=members"))).status).toBe(403);
    expect(db.members).not.toHaveBeenCalled();
  });

  const edits = [
    { id: "a1", resource: "org_member", action: "update", before: { dateOfBirth: "1961-03-07", gender: "Nonbinary", phone: "555" }, after: { dateOfBirth: "1961-03-07", notes: "private" }, ipAddress: "203.0.113.9", userAgent: "x" },
    { id: "a2", resource: "dues_payment", action: "update", before: { amount: "40", member: { dateOfBirth: "1961-03-07" } }, after: { amount: "50", member: { gender: "Nonbinary" } }, ipAddress: null, userAgent: null },
  ];
  it.each([["the audit log", () => auditLogs.GET()], ["the financial edits", () => reports.GET(new Request("https://portal.test/api/reports?reportType=financial-edits"))]] as const)("%s keeps the amounts but no birth date, gender or address for finance", async (_, read) => {
    db.edits.mockResolvedValue(edits);
    asRole("FINANCE");
    const text = await (await read()).text();
    expect(text).toContain('"amount":"50"');
    expect(text).not.toMatch(/1961|Nonbinary|555|private|203\.0/);
    asRole("ORG_ADMIN");
    expect(await (await read()).text()).toContain("1961-03-07");
  });

  it.each([{ ageMin: "60" }, { gender: "Female" }, { sort: "age" }])("neither a report by e-mail nor a campaign goes to people chosen by %j from somebody who may not see it", async (chosen) => {
    requirePermission.mockImplementation(async () => ({ session: { ...session, role: "FINANCE" }, organizationId: "org-a", role: "FINANCE", can: (p: Permission) => canDo("FINANCE", p) || p === "communications:write" }));
    const post = (body: unknown) => new Request("https://portal.test/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const mail = await reportMail.POST(post({ reportType: "DUES_PAYMENT_DETAIL", recipientMode: "filtered_members", filters: chosen, subject: "S", body: "B" }));
    const campaign = await campaigns.POST(post({ title: "T", communicationType: "GENERAL", channel: "EMAIL", subject: "S", body: "B", recipientFilter: { selector: "member_filters", memberFilters: chosen } }));
    expect([mail.status, campaign.status]).toEqual([403, 403]);
    expect(db.members).not.toHaveBeenCalled();
  });

  it("the dues charges page loads only the name of a member, because the page hands it to the browser", () => {
    const page = readFileSync(`${process.cwd()}/src/app/dues/charges/page.tsx`, "utf8");
    expect(page).toContain("member: { select: { id: true, firstName: true, lastName: true } }");
    expect(page).not.toContain("member: true");
  });

  it("the list of stored reports says neither where a file is kept nor how it was made", async () => {
    await reports.GET(new Request("https://portal.test/api/reports"));
    expect(db.exportRows.mock.calls.at(-1)?.[0].omit).toEqual({ fileUrl: true, filters: true, claimId: true });
  });

  it("records the data health file", async () => {
    expect((await dataHealth.GET()).status).toBe(200);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ organizationId: null, actorUserId: "u1", action: "data_health.exported" }));
  });

  it("sends members' addresses to the Reports page only for somebody who can e-mail a report", () => {
    expect(readFileSync(`${process.cwd()}/src/app/reports/page.tsx`, "utf8")).toMatch(/orgMember\.findMany\(\{[^}]*\}[^;]*?email: canSend/);
  });

  it("a download, an e-mail, the phone, an order and a stored file follow one rule", () => {
    for (const file of ["app/api/reports/export/route", "app/api/reports/send/route", "app/api/reports/route", "lib/mobile-report-send", "lib/reports/stored-reports"]) {
      expect(readFileSync(`${process.cwd()}/src/${file}.ts`, "utf8")).toMatch(/[=?] reportFileRefusal\(/);
    }
  });
});

describe("attendance", () => {
  const params = { params: Promise.resolve({ id: "e1" }) };
  const file = (route: { POST: (request: Request, context: typeof params) => Promise<Response> }) => route.POST(new Request("https://portal.test/x", { method: "POST", body: new URLSearchParams() }), params);

  it.each([["event", eventAttendanceFile], ["meeting", meetingAttendanceFile]])("%s: read-only staff can't get the file by asking for it directly; staff who keep the attendance can", async (_, route) => {
    asRole("READ_ONLY");
    expect((await file(route)).status).toBe(403);
    expect(db.attendance).not.toHaveBeenCalled();
    expect(actions()).toEqual(["export.refused"]);
    asRole("STAFF");
    expect((await file(route)).status).toBe(200);
  });

  it.each([["event", eventAttendance], ["meeting", meetingAttendance]])("%s: the page gets names, not whole member records", async (_, route) => {
    asRole("READ_ONLY");
    db.attendance.mockResolvedValue([{ id: "r1", notes: "was ill", correctionReason: "late", member: { id: "m1", firstName: "Ann", lastName: "Berg", email: "a@example.org" } }]);
    const response = await route.GET(new Request("https://portal.test/x"), params);
    expect(db.attendance.mock.calls[0][0].include).toEqual({ member: { select: { id: true, firstName: true, lastName: true, email: true } } });
    expect(await response.text()).not.toContain("was ill");
  });
});

describe("personal details and amounts", () => {
  it("lists leave out birth date, emergency contact and notes for read-only staff", async () => {
    asRole("READ_ONLY");
    await memberList.GET();
    expect(db.members.mock.calls[0][0].omit).toMatchObject({ dateOfBirth: true, emergencyContactPhone: true, notes: true });
    await attendanceList.GET();
    expect(db.attendance.mock.calls[0][0].include.member).toMatchObject({ omit: { dateOfBirth: true } });
  });

  it("a report preview needs the permissions of the pages its data comes from", () => {
    const can = (role: Role) => (permission: Permission) => canDo(role, permission);
    expect(canSeeReport("EXPENDITURES", can("STAFF"))).toBe(false);
    expect(canSeeReport("GENERAL_FINANCIAL", can("STAFF"))).toBe(false);
    expect(canSeeReport("EXPENDITURES", can("FINANCE"))).toBe(true);
    expect(canSeeReport("EXPENDITURES", can("READ_ONLY"))).toBe(true);
    expect(readFileSync(`${process.cwd()}/src/app/reports/page.tsx`, "utf8")).toContain("isReportType(reportType) && canSeeReport(reportType, can)");
  });

  it("the member file leaves the amounts out for somebody who may export but not see dues", async () => {
    const csv = async () => (await memberExport.POST(new Request("https://portal.test/x", { method: "POST", body: new URLSearchParams({ format: "csv" }) }))).text();
    db.members.mockResolvedValue([{ ...member, createdAt: new Date() }]);
    expect(await csv()).toContain("$40.00");
    asRole("ORG_ADMIN", ["dues:read"]);
    expect(await csv()).not.toContain("$40.00");
  });

  it.each([["charges", duesCharges, db.charges], ["payments", duesPayments, db.payments], ["messages", messages, db.messages]])("%s name the member without the personal details", async (_, route, rows) => {
    asRole("FINANCE", ["members:write"]);
    requirePermission.mockResolvedValue({ session, organizationId: "org-a", role: "FINANCE", can: (p: Permission) => p !== "members:write" });
    rows.mockResolvedValue([]);
    await route.GET();
    expect(rows.mock.calls[0][0].include.member).toMatchObject({ omit: { dateOfBirth: true, emergencyContactPhone: true, notes: true } });
  });

  it("the member report is refused to somebody who may export but not see members, and personal details stay out of raw records", async () => {
    asRole("FINANCE", ["members:read"]);
    expect((await reportFile.GET(new Request("https://portal.test/x?reportType=ACTIVE_MEMBER_ROSTER&format=csv"))).status).toBe(403);
    expect((await reports.GET(new Request("https://portal.test/x?reportType=members"))).status).toBe(403);
    asRole("FINANCE");
    expect((await reports.GET(new Request("https://portal.test/x?reportType=members"))).status).toBe(200);
    expect(db.members.mock.calls[0][0].omit).toMatchObject({ dateOfBirth: true, emergencyContactPhone: true });
  });

  it("finance keeps the campaign and event reports it has today", () => {
    for (const type of ["CAMPAIGNS", "EVENTS"]) expect(canSeeReport(type, (p) => canDo("FINANCE", p))).toBe(true);
  });

  it("a background report that failed isn't called an export", () => {
    const source = readFileSync(`${process.cwd()}/src/lib/reports.ts`, "utf8");
    for (const entry of source.match(/createAuditEvent\(\{[\s\S]*?\n\s+\}\);/g)!) expect(/"FAILED"/.test(entry)).toBe(entry.includes('"export.failed"'));
  });
});

describe("age, birth date and gender", () => {
  const PERSONAL = { gender: "Nonbinary", ageMin: "60", ageMax: "70", dobStart: "1961-01-01", dobEnd: "1961-12-31", sort: "age", city: "Dover" };
  const file = (format: string, fields = {}) => memberExport.POST(new Request("https://portal.test/x", { method: "POST", body: new URLSearchParams({ format, ...fields }) }));
  const headers = async (format: string) => {
    const response = await file(format);
    if (format === "csv") return (await response.text()).split("\r\n")[0].split(",").map((name) => name.replaceAll('"', ""));
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await response.arrayBuffer());
    return (book.worksheets[0].getRow(1).values as string[]).filter(Boolean);
  };

  it.each(["csv", "xlsx"])("are in the %s file of an administrator, not in that of finance, which keeps the rest", async (format) => {
    const all = await headers(format);
    expect(all).toEqual(expect.arrayContaining(["DOB", "Age", "Gender"]));
    asRole("FINANCE");
    expect(await headers(format)).toEqual(all.filter((name) => !["DOB", "Age", "Gender"].includes(name)));
    expect(all).toContain("Outstanding Dues");
  });

  it("nor are they in an empty file", async () => {
    db.members.mockResolvedValue([]);
    asRole("FINANCE");
    expect(await (await file("csv")).text()).not.toMatch(/DOB|Age|Gender/);
  });

  it("nor on the page for printing", async () => {
    expect(await (await print()).text()).toContain("<th>Age</th>");
    asRole("FINANCE");
    const html = await (await print()).text();
    expect(html).not.toContain("<th>Age</th>");
    expect(html).toContain("<th>Outstanding</th>");
    expect(html.match(/<th>/g)).toHaveLength(html.match(/<td>/g)!.length);
  });

  it.each([["file", () => file("csv", PERSONAL)], ["page for printing", () => print(PERSONAL)]] as const)("can't be found out by filtering or sorting the %s", async (_, ask) => {
    await ask();
    expect(JSON.stringify(db.members.mock.calls[0][0].where)).toMatch(/gender.*|dateOfBirth/);
    db.members.mockClear();
    audit.mockClear();
    asRole("FINANCE");
    await ask();
    const query = JSON.stringify(db.members.mock.calls[0][0]);
    expect(query).not.toMatch(/gender|dateOfBirth/);
    expect(query).toContain("Dover");
    expect(audit.mock.calls[0][0].metadata.filters).toBe("city: Dover");
  });

  it("the page of members offers and applies those filters only to whoever maintains the records", () => {
    const page = readFileSync(`${process.cwd()}/src/app/members/page.tsx`, "utf8");
    expect(page).toContain("allowedMemberFilters(parseMemberFilters(resolvedSearchParams), can)");
    expect(page.match(/\{showPersonal \? \([\s\S]*?\) : null\}/)![0].match(/name="(\w+)"/g)).toEqual(['name="gender"', 'name="ageMin"', 'name="ageMax"', 'name="dobStart"', 'name="dobEnd"']);
  });

  const report = { title: "x", columns: ["Name", "Age", "Gender", "Outstanding Dues"], rows: [{ Name: "Ann", Age: 65, Gender: "F", "Outstanding Dues": "$1" }], summary: [], pdfColumns: ["Name", "Age"], metadata: { reportType: "MEMBER_DEMOGRAPHICS" } } as unknown as ReportData;
  const may = (role: Role) => (permission: Permission) => canDo(role, permission);

  it("are left out of member reports for finance, and only they", () => {
    expect(withoutAgeAndGender(report, may("ORG_ADMIN"))).toBe(report);
    expect(withoutAgeAndGender(report, may("FINANCE"))).toMatchObject({ columns: ["Name", "Outstanding Dues"], pdfColumns: ["Name"], rows: [{ Name: "Ann", "Outstanding Dues": "$1" }] });
    expect(allowedReportFilters(PERSONAL, may("FINANCE"))).toEqual({ city: "Dover" });
  });

  it("everything that builds a report leaves them out", () => {
    for (const file of ["app/api/reports/export/route.ts", "app/api/reports/send/route.ts", "app/reports/page.tsx", "lib/mobile-report-send.ts"]) {
      const source = readFileSync(`${process.cwd()}/src/${file}`, "utf8");
      expect(source.match(/withoutAgeAndGender\(/g), file).toHaveLength(1);
      expect(source.match(/buildReport\(\{/g), file).toHaveLength(1);
    }
  });

  it("a message to recipients chosen by them is refused, not sent to more people", () => {
    expect(choosesByPersonalDetails({ ageMin: "60" }, may("FINANCE"))).toBe(true);
    expect(choosesByPersonalDetails({ ageMin: "", city: "Dover" }, may("FINANCE"))).toBe(false);
    expect(choosesByPersonalDetails({ ageMin: "60" }, may("STAFF"))).toBe(false);
    expect(choosesByPersonalDetails(undefined, may("FINANCE"))).toBe(false);
    expect(choosesByPersonalDetails({ sort: "age" }, may("FINANCE"))).toBe(true);
    expect(choosesByPersonalDetails({ sort: "lastName" }, may("FINANCE"))).toBe(false);
    for (const file of ["reports/send", "communications/campaigns", "communications/campaigns/preview-recipients", "mobile/admin/campaigns", "mobile/admin/campaigns/preview-recipients"]) {
      expect(readFileSync(`${process.cwd()}/src/app/api/${file}/route.ts`, "utf8"), file).toMatch(/choosesByPersonalDetails\(/);
    }
  });
});
