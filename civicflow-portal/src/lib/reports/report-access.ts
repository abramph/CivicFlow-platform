import type { Permission, Role } from "@/lib/rbac";
import type { ReportData } from "@/lib/reports/report-builder";

/**
 * What a person must be allowed to see before a report may show it to them.
 * Opening the Reports page is not enough: each report asks for the same
 * permissions as the pages its data comes from, whoever or whatever builds
 * it (preview, page, download, e-mail, phone app, background job).
 *
 * A type that isn't listed needs every one of these, so a new report is
 * closed until someone decides who may see it.
 */
const REPORT_PERMISSIONS: Record<string, Permission[]> = {
  GENERAL_FINANCIAL: ["contributions:read", "dues:read", "expenditures:read"],
  CONTRIBUTIONS: ["contributions:read"],
  // Finance has always had these two without campaigns:read and events:read; Step 3 sorts that out.
  CAMPAIGNS: ["contributions:read"],
  EVENTS: ["reports:read"],
  DUES: ["dues:read"],
  MONTHLY_DUES_COLLECTION: ["dues:read"],
  DUES_PAYMENT_DETAIL: ["dues:read"],
  OUTSTANDING_DUES: ["dues:read"],
  DUES_CURRENT_MEMBERS: ["dues:read"],
  FULL_YEAR_DUES_PAID: ["dues:read"],
  DELINQUENT_MEMBERS: ["dues:read"],
  DELINQUENT_MEMBER_ROSTER: ["members:read", "dues:read"],
  CAMPAIGN_PAYERS: ["contributions:read"],
  EXPENDITURES: ["expenditures:read"],
  PAYMENT_RECONCILIATION: ["dues:read", "contributions:read"],
  ATTENDANCE: ["attendance:read"],
  MEETING_ATTENDANCE: ["attendance:read"],
  COMMUNICATIONS: ["communications:read"],
  MEMBERS: ["members:read"],
  MEMBER_LOCATION: ["members:read"],
  MEMBER_DEMOGRAPHICS: ["members:read"],
  ACTIVE_MEMBER_ROSTER: ["members:read"],
  INACTIVE_MEMBER_ROSTER: ["members:read"],
  TERMINATED_MEMBER_ROSTER: ["members:read"],
  // Names used by the older preview endpoint.
  "FOLLOW-UPS": ["communications:read"],
  "COMMUNICATION-CAMPAIGNS": ["communications:read"],
  "COMMUNICATION-DELIVERY": ["communications:read"],
  "FAILED-COMMUNICATIONS": ["communications:read"],
  "ELECTRONIC-PAYMENT-IMPORTS": ["dues:read", "contributions:read"],
  "RECONCILIATION-PENDING": ["dues:read", "contributions:read"],
  "POSTED-ELECTRONIC-PAYMENTS": ["dues:read", "contributions:read"],
  "MEETING-ATTENDANCE": ["attendance:read"],
  "EVENT-ATTENDANCE": ["attendance:read"],
  "MEMBER-TRANSITIONS": ["members:read"],
  "STATUS-TRANSITIONS": ["members:read"],
  "DELINQUENT-MEMBERS": ["members:read", "dues:read"],
  "INACTIVE-MEMBERS": ["members:read"],
  "DUES-AGING": ["dues:read"],
  "DUES-ADJUSTMENTS": ["dues:read"],
  "FINANCIAL-EDITS": ["audit_logs:read", "dues:read", "contributions:read", "expenditures:read"],
  "VOIDED-CORRECTED-TRANSACTIONS": ["expenditures:read"],
};

const EVERYTHING: Permission[] = ["members:read", "dues:read", "contributions:read", "expenditures:read", "communications:read", "attendance:read", "audit_logs:read"];

export function reportPermissions(reportType: string): Permission[] {
  return REPORT_PERMISSIONS[reportType.toUpperCase()] ?? EVERYTHING;
}

export function canSeeReport(reportType: string, can: (permission: Permission) => boolean): boolean {
  return reportPermissions(reportType).every(can);
}

export const REPORT_DENIED = "Your role doesn't include the information in this report.";

/** As files, these also need a finance or administrator role, whatever else a role was given. */
export const FINANCIAL_REPORTS: ReadonlySet<string> = new Set([
  "GENERAL_FINANCIAL",
  "CONTRIBUTIONS",
  "CAMPAIGNS",
  "EVENTS",
  "DUES",
  "MONTHLY_DUES_COLLECTION",
  "DUES_PAYMENT_DETAIL",
  "OUTSTANDING_DUES",
  "DUES_CURRENT_MEMBERS",
  "FULL_YEAR_DUES_PAID",
  "DELINQUENT_MEMBERS",
  "CAMPAIGN_PAYERS",
  "EXPENDITURES",
  "PAYMENT_RECONCILIATION",
  // Shows Outstanding Dues per member, same as DELINQUENT_MEMBERS above.
  "DELINQUENT_MEMBER_ROSTER",
]);
const FINANCIAL_ROLES: ReadonlySet<string> = new Set(["SUPER_ADMIN", "ORG_OWNER", "ORG_ADMIN", "FINANCE"]);

/**
 * Why this person may not have this report as a file, or null if they may.
 * The one rule for a download, an e-mail, the phone app, ordering a file and
 * fetching one made earlier. reports:export is checked by the caller.
 */
export function reportFileRefusal(reportType: string, role: Role | string, can: (permission: Permission) => boolean): string | null {
  if (FINANCIAL_REPORTS.has(reportType.toUpperCase()) && !FINANCIAL_ROLES.has(role)) return "Financial reports require a finance or administrator role.";
  return canSeeReport(reportType, can) ? null : REPORT_DENIED;
}

const CONTACT_COLUMNS = ["Email", "Phone", "City", "State", "ZIP", "County", "Country"];
const AGE_AND_GENDER = ["Age", "Gender"];
const PERSONAL_COLUMNS = [...AGE_AND_GENDER, "Status Reason"];
const PERSONAL_FILTERS = new Set(["gender", "ageMin", "ageMax", "dobStart", "dobEnd"]);
/** Putting people in order of age tells it as well as choosing by it. */
const byAgeOrGender = (name: string, value: unknown) => PERSONAL_FILTERS.has(name) || (name === "sort" && value === "age");

function without(report: ReportData, hidden: ReadonlySet<string>): ReportData {
  if (!report.columns.some((column) => hidden.has(column))) return report;
  return {
    ...report,
    columns: report.columns.filter((column) => !hidden.has(column)),
    ...(report.pdfColumns ? { pdfColumns: report.pdfColumns.filter((column) => !hidden.has(column)) } : {}),
    rows: report.rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => !hidden.has(column)))),
  };
}

/** The report without age and gender, unless this person maintains the member records. */
export function withoutAgeAndGender(report: ReportData, can: (permission: Permission) => boolean): ReportData {
  return can("members:write") ? report : without(report, new Set(AGE_AND_GENDER));
}

/**
 * The same report with only the columns this person may see. Not used before
 * Step 3: until then the member page shows the same details to the same people.
 */
export function limitReport(report: ReportData, can: (permission: Permission) => boolean): ReportData {
  const hidden = new Set([...(can("members:read") ? [] : CONTACT_COLUMNS), ...(can("members:write") ? [] : PERSONAL_COLUMNS), ...(report.metadata.reportType.includes("ATTENDANCE") && !can("attendance:write") ? ["Notes"] : [])]);
  return without(report, hidden);
}

/** Report filters without the ones that would sort people by age or gender. */
export function allowedReportFilters(filters: Record<string, unknown>, can: (permission: Permission) => boolean): Record<string, unknown> {
  if (can("members:write")) return filters;
  return Object.fromEntries(Object.entries(filters).filter(([name, value]) => !byAgeOrGender(name, value)));
}

/**
 * Whether somebody chooses recipients by age or gender without being allowed
 * to see either. A message must then be refused: leaving the filter out, as in
 * a list, would send it to more people than were meant.
 */
export function choosesByPersonalDetails(filters: unknown, can: (permission: Permission) => boolean): boolean {
  if (can("members:write") || typeof filters !== "object" || filters === null) return false;
  return Object.entries(filters).some(([name, value]) => byAgeOrGender(name, value) && Boolean(value));
}
export const PERSONAL_CHOICE_DENIED = "Your role doesn't include choosing recipients by age or gender.";
