import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Permission, Role } from "@/lib/rbac";

/**
 * Finance and read-only roles look members up without birth date, gender,
 * emergency contact, officers' notes and the reason for a change of standing.
 * An owner can add members:personal:read to a role that needs them.
 */
const state = vi.hoisted(() => ({ can: (() => false) as (permission: string) => boolean, rows: {} as Record<string, unknown>, calls: [] as [string, unknown][] }));
vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy({}, {
    get: (_, model: string) => new Proxy({}, {
      get: (__, method: string) => async (input: unknown) => {
        state.calls.push([`${model}.${method}`, input]);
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
vi.mock("@/lib/labs/pta/guard", async () => {
  const guards = await import("@/lib/auth-guards");
  return { requirePtaAccess: (permission: Permission) => guards.requirePermission(permission, "throw"), getPtaPageGate: async (permission: string) => ({ ...(await guards.requirePermission(permission as Permission)), access: { available: true } }), requirePtaVertical: async () => undefined, requirePtaHouseholdSelfAccess: async () => undefined, requireCommitteeManageOrChair: async () => undefined };
});
vi.mock("@/lib/env", async (original) => ({ ...(await original<object>()), isPtaVolunteerHoursOrgAllowed: () => true, isPtaVolunteerHoursPlatformEnabled: () => true }));
vi.mock("@/lib/hoa/guard", async () => {
  const guards = await import("@/lib/auth-guards");
  return { requireHoaPropertyRead: () => guards.requirePermission("hoa:properties:read", "throw"), requireHoaPropertyWrite: async () => undefined };
});
vi.mock("@/lib/labs/access", async (original) => ({ ...(await original<object>()), requireOrganizationLabFeature: async () => undefined }));
vi.mock("@/lib/mobile-admin-pta", async () => {
  const guards = await import("@/lib/auth-guards");
  return { requireMobilePtaHouseholdsPermission: async (_: Request, __: string, permission: Permission) => ({ userId: "u1", email: "treasurer@example.test", role: "FINANCE", can: (await guards.requirePermission(permission, "throw")).can }) };
});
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

import { GET as hoaPropertyRoute } from "@/app/api/hoa/properties/[propertyId]/route";
import { GET as importRoute } from "@/app/api/imports/[id]/route";
import { GET as boardRoute } from "@/app/api/labs/pta/board/positions/[positionId]/route";
import { GET as committeeRoute } from "@/app/api/labs/pta/committees/[committeeId]/route";
import { GET as committeesRoute } from "@/app/api/labs/pta/committees/route";
import { GET as householdRoute, PATCH as householdPatch } from "@/app/api/labs/pta/households/[householdId]/route";
import { GET as householdsRoute } from "@/app/api/labs/pta/households/route";
import { GET as transitionRoute } from "@/app/api/labs/pta/transitions/[transitionId]/route";
import { POST as primaryContact } from "@/app/api/labs/pta/households/[householdId]/primary-contact/route";
import { GET as previewRoute } from "@/app/api/labs/pta/volunteer-hours/periods/[periodId]/preview/route";
import VolunteerPeriodPage from "@/app/labs/pta/settings/volunteer-hours/periods/[periodId]/page";
import { evaluateMemberDelinquency } from "@/lib/member-delinquency";
import { GET as volunteerAuditRoute } from "@/app/api/labs/pta/volunteer-hours/audit/route";
import { GET as assignmentsRoute } from "@/app/api/labs/pta/volunteer-hours/periods/[periodId]/assignments/route";
import { GET as disputesRoute } from "@/app/api/labs/pta/volunteer-hours/periods/[periodId]/disputes/route";
import { GET as flagsRoute } from "@/app/api/labs/pta/volunteer-hours/periods/[periodId]/review-flags/route";
import { GET as campaignsRoute } from "@/app/api/communications/campaigns/route";
import { GET as submissionRoute } from "@/app/api/member-intake/submissions/[id]/route";
import { GET as mobileHouseholdRoute, PATCH as mobileHouseholdPatch } from "@/app/api/mobile/admin/pta/households/[householdId]/route";
import { GET as mobileHouseholdsRoute } from "@/app/api/mobile/admin/pta/households/route";
import { GET as mobileChangesRoute } from "@/app/api/mobile/admin/pta/change-requests/route";
import { exceptionLabel } from "@/lib/labs/pta/volunteer-hours/reports/shared";
import { DETAIL_ACTIVITY_COLUMNS } from "@/lib/labs/pta/volunteer-hours/reports/detail-activity";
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

/** What officers write about people outside the member record. */
describe("notes and reasons of the special areas", () => {
  const NOTE = "Private-note";
  const web = new Request("https://portal.test/api");
  const phone = new Request("https://portal.test/api?organizationId=org-1");
  const at = <T extends string>(key: T) => ({ params: Promise.resolve({ [key]: "x1" } as Record<T, string>) });
  const text = async (answer: Promise<Response>) => (await answer).text();
  const household = { id: "x1", displayName: "Bell family", notes: NOTE, createdAt: day, adults: [{ id: "a1", name: "Ann Bell", email: "ann@example.test", backgroundCheckStatus: NOTE }], students: [] };
  const committee = { id: "x1", name: "Fair", chair: { id: "a1", name: "Ann Bell", backgroundCheckStatus: NOTE }, coChair: null, members: [] };
  beforeEach(() => {
    state.calls = [];
    const profile = { ptaVolunteerRequirementsEnabled: true, ptaVolunteerReportsEnabled: true };
    Object.assign(state.rows, {
      "ptaProfile.findUnique": profile, "ptaProfile.findFirst": profile,
      "ptaHousehold.findFirst": household, "ptaHousehold.findMany": [household], "ptaHousehold.update": household,
      "ptaCommittee.findFirst": committee, "ptaCommittee.findMany": [committee],
      "ptaBoardPosition.findFirst": { id: "x1", name: "Treasurer" }, "ptaOfficerAssignment.findMany": [{ id: "o1", personName: "Ann Bell", notes: NOTE }],
      "ptaBoardTransition.findFirst": { id: "x1", status: "PREPARING", notes: NOTE, fromSchoolYear: { label: "26" }, toSchoolYear: { label: "27" }, handoffs: [{ id: "h1", notes: NOTE, status: "PENDING", position: { id: "p1", name: "Treasurer", sortOrder: 1 }, outgoingAssignment: null, incomingAssignment: null, checklistItems: [] }] },
      "ptaVolunteerRequirementPeriod.findFirst": { id: "x1", name: "Year 26", requiredMinutesDefault: 600, status: "ACTIVE", startDate: day, endDate: day, volunteerDeadline: day, buyoutDeadline: day, createdAt: day, updatedAt: day },
      "ptaHouseholdAdult.findFirst": { id: "a1", householdId: "x1", organizationId: "org-1", name: "Ann Bell" },
      "ptaVolunteerRequirementAssignment.findMany": [{ id: "v1", scopeType: "HOUSEHOLD", scopeRefId: "x1", householdId: "x1", assignmentType: "EXEMPT_FULL", minutesOverride: null, exemptUntil: null, createdAt: day, updatedAt: day, reason: NOTE, household: { displayName: "Bell family" } }],
      "ptaVolunteerHourDispute.findMany": [{ id: "d1", status: "OPEN", createdAt: day, description: NOTE, adminNotes: NOTE }],
      "ptaVolunteerReviewFlag.findMany": [{ id: "f1", status: "OPEN", createdAt: day, description: NOTE, resolutionNotes: NOTE }],
      "ptaFamilyChangeRequest.findMany": [{ id: "c1", household: { displayName: "Bell family" }, payload: {}, decisionNotes: NOTE }],
      "property.findFirst": { id: "x1", addressLine1: "1 Main St", notes: NOTE, residents: [] },
      "communicationCampaign.findMany": [{ id: "m1", title: "June news", recipientFilter: { mode: "FILTERED", memberFilters: { ageMin: NOTE } } }],
      "importBatch.findFirst": { id: "x1", importKind: "COMMUNITY_MEMBERS" },
      "importRow.findMany": [{ id: "r1", matchedRecordId: null, rawData: { Birthday: NOTE }, normalizedData: { firstName: "Ann", lastName: "Bell", dateOfBirth: NOTE } }],
      "memberIntakeSubmission.findFirst": {
        id: "x1", organizationId: "org-1", formId: "f", candidateMemberIds: [], matchedMemberId: null, rejectionReason: NOTE, fieldValues: { first: "Ann", born: NOTE, illness: NOTE },
        form: { name: "Join", fields: [{ fieldKey: "first", targetField: "firstName" }, { fieldKey: "born", targetField: "dateOfBirth" }, { fieldKey: "illness", targetField: null }] },
      },
    });
    state.rows["auditEvent.findMany"] = [{ id: "e1", action: "pta.volunteer_hours.exempted", resource: "pta_volunteer_requirement_assignment", before: null, after: { reason: NOTE }, ipAddress: "192.0.2.1", userAgent: "x" }];
  });

  /** address, the role that gets in, what it keeps */
  const places: [string, Role, string, () => Promise<string>][] = [
    ["households", "FINANCE", "ann@example.test", () => text(householdsRoute(web))],
    ["one household", "FINANCE", "Bell family", () => text(householdRoute(web, at("householdId")))],
    ["households on the phone", "FINANCE", "Bell family", () => text(mobileHouseholdsRoute(phone))],
    ["one household on the phone", "FINANCE", "Bell family", () => text(mobileHouseholdRoute(phone, at("householdId")))],
    ["family changes on the phone", "FINANCE", "Bell family", () => text(mobileChangesRoute(phone))],
    ["committees", "FINANCE", "Ann Bell", () => text(committeesRoute())],
    ["one committee", "FINANCE", "Ann Bell", () => text(committeeRoute(web, at("committeeId")))],
    ["history of a board position", "FINANCE", "Ann Bell", () => text(boardRoute(web, at("positionId")))],
    ["board transition", "FINANCE", "Treasurer", () => text(transitionRoute(web, at("transitionId")))],
    ["history of volunteer hours", "FINANCE", "pta.volunteer_hours.exempted", () => text(volunteerAuditRoute(web))],
    ["HOA property", "FINANCE", "1 Main St", () => text(hoaPropertyRoute(web, at("propertyId")))],
    ["messages chosen by age", "FINANCE", "June news", () => text(campaignsRoute())],
    ["volunteer requirements", "READ_ONLY", "Bell family", () => text(assignmentsRoute(web, at("periodId")))],
    ["volunteer disputes", "READ_ONLY", "d1", () => text(disputesRoute(web, at("periodId")))],
    ["volunteer review flags", "READ_ONLY", "f1", () => text(flagsRoute(web, at("periodId")))],
    ["rows of an import", "READ_ONLY", "r1", () => text(importRoute(web, at("id")))],
    ["a volunteer period's page", "READ_ONLY", "Year 26", () => markup(VolunteerPeriodPage(at("periodId")))],
    ["preview of volunteer requirements", "READ_ONLY", "Bell family", () => text(previewRoute(web, at("periodId")))],
    ["choosing a household's first contact", "FINANCE", "Bell family", () => text(primaryContact(new Request("https://portal.test/api", { method: "POST", body: JSON.stringify({ adultId: "a1" }) }), at("householdId")))],
    ["a membership form somebody sent in", "READ_ONLY", "Ann", () => text(submissionRoute(web, at("id")))],
  ];

  it.each(places)("%s: %s gets the rest, not those", async (_, name, kept, open) => {
    as(name);
    const answer = await open();
    expect(answer).not.toContain('"ok":false');
    expect(answer).toContain(kept);
    expect(answer).not.toContain(NOTE);
  });

  it.each(places)("%s: an administrator still gets them", async (_, __, ___, open) => {
    as("ORG_ADMIN");
    expect(await open()).toContain(NOTE);
  });

  it.each([
    ["web", () => householdPatch(new Request("https://portal.test/api", { method: "PATCH", body: JSON.stringify({ displayName: "Bell", notes: null }) }), at("householdId"))],
    ["phone", () => mobileHouseholdPatch(new Request("https://portal.test/api", { method: "PATCH", body: JSON.stringify({ organizationId: "org-1", displayName: "Bell", notes: null }) }), at("householdId"))],
  ])("saving a household without seeing its notes doesn't empty them (%s)", async (_, save) => {
    const saved = () => state.calls.filter(([call]) => call === "ptaHousehold.update").map(([, input]) => (input as { data: object }).data);
    as("FINANCE");
    expect(await text(save())).not.toContain(NOTE);
    expect(saved()).toHaveLength(1);
    expect((saved()[0] as { notes?: unknown }).notes).toBeUndefined();
    as("ORG_ADMIN");
    await save();
    expect(saved()[1]).toMatchObject({ notes: null });
  });

  it("volunteer reports name the kind of exception, never why", () => {
    expect(exceptionLabel("STANDARD")).toBeNull();
    expect(exceptionLabel("EXEMPT")).toBe("Exempt");
    expect(DETAIL_ACTIVITY_COLUMNS.map((column) => column.header)).not.toContain("Notes");
  });

  it("generating dues answers with the standing, not with the member's record", async () => {
    Object.assign(state.rows, { "orgSettings.upsert": { timezone: "America/New_York", gracePeriodDays: 0, delinquentAfterMonths: 1, delinquentAfterDays: null, autoMarkDelinquent: true }, "orgMember.update": { id: "m1", isDelinquent: false, delinquentSince: null } });
    await evaluateMemberDelinquency("m1");
    const update = state.calls.find(([call]) => call === "orgMember.update");
    expect((update![1] as { select: object }).select).toEqual({ id: true, isDelinquent: true, delinquentSince: true });
  });

  it("finance keeps the amounts and reasons of payments in the histories", () => {
    for (const resource of ["pta_volunteer_buyout_purchase", "contribution", "dues_payment"]) {
      expect(visibleAuditEvent({ resource, before: null, after: { amount: "10", reason: "Paid twice", memberNotes: NOTE }, ipAddress: null, userAgent: null }, role("FINANCE")).after).toEqual({ amount: "10", reason: "Paid twice" });
    }
  });
});
