import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Permission, Role } from "@/lib/rbac";

/**
 * Finance and read-only roles look members up without birth date, gender,
 * emergency contact, officers' notes and the reason for a change of standing.
 * An owner can add members:personal:read to a role that needs them.
 */
const state = vi.hoisted(() => ({ can: (() => false) as (permission: string) => boolean, rows: {} as Record<string, unknown> }));
vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy({}, {
    get: (_, model: string) => new Proxy({}, {
      get: (__, method: string) => async () => {
        const known = state.rows[`${model}.${method}`];
        if (known !== undefined) return known;
        if (method === "findMany" || method === "groupBy") return [];
        if (method === "count") return 0;
        if (method === "aggregate") return { _sum: {}, _count: { id: 0 }, _max: {} };
        return null;
      },
    }),
  }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/organization-time", () => ({ getOrganizationTimeZone: async () => "America/New_York" }));
vi.mock("@/lib/audit", () => ({ createAuditEvent: async () => undefined }));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
vi.mock("@/lib/member-intake/reporting", () => ({ getMemberIntakeProvenance: async () => null }));
vi.mock("@/lib/dues-ledger", async (original) => ({ ...(await original<object>()), duesCreditCents: async () => 0 }));
vi.mock("@/lib/dues-outstanding", async (original) => ({ ...(await original<object>()), outstandingDuesCents: async () => 4200 }));
vi.mock("@/lib/giving/gift-totals", async (original) => ({ ...(await original<object>()), totalNetGifts: async () => 0 }));
vi.mock("@/lib/member-standing", async (original) => ({ ...(await original<object>()), inviteRefusals: async () => new Map() }));
vi.mock("@/lib/auth-guards", async (original) => {
  const guards = await original<typeof import("@/lib/auth-guards")>();
  return {
    ...guards,
    requirePermission: async (permission: string) => {
      if (!state.can(permission)) throw new guards.ForbiddenError();
      return { organizationId: "org-1", role: "FINANCE", session: { userId: "u1", userEmail: "treasurer@example.test" }, can: state.can };
    },
  };
});

import AttendanceDetailPage from "@/app/attendance/[id]/page";
import { GET as meetingRoute } from "@/app/api/meetings/[id]/route";
import { GET as meetingAuditRoute } from "@/app/api/meetings/[id]/attendance/audit/route";
import { GET as timelineRoute } from "@/app/api/members/[id]/timeline/route";
import { GET as reportsRoute } from "@/app/api/reports/route";
import MemberProfilePage from "@/app/members/[id]/page";
import MemberTimelinePage from "@/app/members/[id]/timeline/page";
import { requiresAdministrativeSeat } from "@/lib/admin-seat-policy";
import { attachmentPermission } from "@/lib/attachments";
import { seesPersonalDetails, visibleAuditEvent } from "@/lib/member-visibility";
import { canDo, permissionsFor } from "@/lib/rbac";
import type { ReportData } from "@/lib/reports/report-builder";
import { allowedReportFilters, choosesByPersonalDetails, limitReport } from "@/lib/reports/report-access";

const PERSONAL: Permission = "members:personal:read";
const role = (name: Role, ...extra: Permission[]) => (permission: Permission) => canDo(name, permission) || extra.includes(permission);
const as = (name: Role, ...extra: Permission[]) => { state.can = role(name, ...extra) as (permission: string) => boolean; };
const context = { params: Promise.resolve({ id: "m1" }) };
const markup = async (page: Promise<ReactElement>) => renderToStaticMarkup(await page);

const SECRETS = ["Feb 3, 1961", "Nonbinary-value", "Emergency-Name", "555-0911", "Officer-note", "Status-reason", "Manual-title", "Internal-remark", "Away-because"];
const day = new Date("2026-12-01T12:00:00Z");
const entry = (id: string, eventType: string, more: object) => ({ id, organizationId: "org-1", memberId: "m1", eventType, title: eventType, description: null, oldValue: null, newValue: null, occurredAt: day, createdAt: day, member: { firstName: "Ann", lastName: "Bell" }, ...more });
const TIMELINE = [
  entry("t1", "MANUAL", { title: "Manual-title", description: "Officer-note" }),
  entry("t2", "TERMINATED", { title: "Membership terminated", description: "Status-reason — Internal-remark", newValue: { membershipStatus: "terminated", reasonCode: "OTHER", reason: "Status-reason" } }),
  entry("t3", "UPDATED", { title: "Dues adjustment recorded", description: "Hardship waiver", newValue: { duesAdjustmentId: "a1", amount: "10" } }),
];

beforeEach(() => {
  state.rows = {
    "orgMember.findFirst": {
      id: "m1", organizationId: "org-1", firstName: "Ann", lastName: "Bell", preferredName: null, email: "ann@example.test", phone: "555-0100", dateOfBirth: new Date("1961-02-03T12:00:00Z"), gender: "Nonbinary-value",
      emergencyContactName: "Emergency-Name", emergencyContactPhone: "555-0911", notes: "Officer-note", statusChangeReason: "Status-reason", membershipStatus: "active", isDelinquent: true, delinquentSince: day, userId: null,
      membershipCategory: { name: "Senior (65+)" }, joinDate: day, addressLine1: "1 Main St", city: "Dover",
    },
    "memberTimelineEvent.findMany": TIMELINE,
    "attendanceRecord.findFirst": { id: "r1", attendanceStatus: "EXCUSED", meetingTitle: "June", meetingDate: day, notes: "Away-because", correctionReason: "Away-because", member: { id: "m1", firstName: "Ann", lastName: "Bell" }, event: null, recordedBy: null },
    "attendanceRecord.findMany": [{ id: "r1", notes: "Away-because", correctionReason: "Away-because" }],
    "meeting.findFirst": { id: "g1", title: "June", attendanceRecords: [{ id: "r1", notes: "Away-because", correctionReason: "Away-because" }] },
    "auditEvent.findMany": [{ id: "e1", resource: "attendance_record", before: { notes: "Away-because" }, after: null, ipAddress: "192.0.2.1", userAgent: "x" }],
  };
});

const everything: [string, () => Promise<string>][] = [
  ["member profile", () => markup(MemberProfilePage(context))],
  ["member timeline", () => markup(MemberTimelinePage(context))],
  ["timeline address", async () => (await timelineRoute(new Request("https://portal.test"), context)).text()],
  ["attendance page", () => markup(AttendanceDetailPage(context))],
  ["meeting address", async () => (await meetingRoute(new Request("https://portal.test"), context)).text()],
  ["meeting history address", async () => (await meetingAuditRoute(new Request("https://portal.test"), context)).text()],
  ...["member-transitions", "attendance"].map((type): [string, () => Promise<string>] => [`reports address, ${type}`, async () => (await reportsRoute(new Request(`https://portal.test/api/reports?type=${type}&reportType=${type}`))).text()]),
];

describe("personal details", () => {
  it.each(everything)("%s: finance gets none of them", async (_, open) => {
    as("FINANCE");
    const text = await open();
    expect(text).not.toMatch(/"ok":false/);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  });

  it.each(everything.filter(([name]) => !/reports address/.test(name)))("%s: neither does a read-only role", async (_, open) => {
    as("READ_ONLY");
    const text = await open();
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  });

  it.each(everything)("%s: whoever maintains the records still gets them", async (_, open) => {
    as("ORG_ADMIN");
    const text = await open();
    expect(SECRETS.some((secret) => text.includes(secret))).toBe(true);
  });

  it("finance keeps the name, contact details, standing, category and what is owed", async () => {
    as("FINANCE");
    const text = await markup(MemberProfilePage(context));
    for (const kept of ["Ann Bell", "ann@example.test", "555-0100", "1 Main St", "Delinquent", "Senior (65+)", "$42.00", "Hardship waiver", "Dues &amp; Payments"]) expect(text).toContain(kept);
    for (const gone of ["Date of Birth", "Gender", "Emergency Contact", "Edit Member", "Member Documents"]) expect(text).not.toContain(gone);
  });

  it("an owner can give them to finance: the profile then shows them, still without editing or documents", async () => {
    as("FINANCE", PERSONAL);
    const text = await markup(MemberProfilePage(context));
    for (const shown of ["Feb 3, 1961", "Nonbinary-value", "Emergency-Name", "Officer-note", "Status-reason"]) expect(text).toContain(shown);
    for (const gone of ["Edit Member", "Member Documents"]) expect(text).not.toContain(gone);
  });
});

describe("members:personal:read", () => {
  it("comes with maintaining the records and with no finance, read-only or member role", () => {
    for (const name of ["SUPER_ADMIN", "ORG_OWNER", "ORG_ADMIN", "STAFF"] as const) expect(canDo(name, PERSONAL), name).toBe(true);
    for (const name of ["FINANCE", "READ_ONLY", "MEMBER"] as const) expect(canDo(name, PERSONAL) || seesPersonalDetails(role(name)), name).toBe(false);
  });

  it("an administrator role saved before it existed loses nothing", () => {
    expect(seesPersonalDetails((permission) => permission === "members:write")).toBe(true);
  });

  it("doesn't turn a read-only role into a paid seat", () => {
    expect(requiresAdministrativeSeat([...permissionsFor("READ_ONLY"), PERSONAL])).toBe(false);
  });

  it("doesn't open whole audit entries or member documents", () => {
    const row = { resource: "member", before: { gender: "x" }, after: null, ipAddress: "192.0.2.1", userAgent: "x" };
    expect(visibleAuditEvent(row, role("FINANCE", PERSONAL))).toMatchObject({ before: null, ipAddress: null });
    expect(attachmentPermission("MEMBER", "read")).toBe("members:write");
  });

  it("opens the columns, filters and choices of reports and messages, which finance otherwise lacks", () => {
    const report = { title: "x", columns: ["Name", "Status Reason", "Age", "Gender", "Email"], rows: [{ Name: "Ann", "Status Reason": "r", Age: 65, Gender: "x", Email: "e" }], summary: [], metadata: { reportType: "TERMINATED_MEMBER_ROSTER" } } as unknown as ReportData;
    expect(limitReport(report, role("FINANCE"))).toMatchObject({ columns: ["Name", "Email"], rows: [{ Name: "Ann", Email: "e" }] });
    expect(limitReport(report, role("FINANCE", PERSONAL))).toBe(report);
    expect(allowedReportFilters({ ageMin: "60" }, role("FINANCE"))).toEqual({});
    expect(allowedReportFilters({ ageMin: "60" }, role("FINANCE", PERSONAL))).toEqual({ ageMin: "60" });
    expect(choosesByPersonalDetails({ ageMin: "60" }, role("FINANCE", PERSONAL))).toBe(false);
  });
});
