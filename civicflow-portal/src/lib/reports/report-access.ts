import type { Permission } from "@/lib/rbac";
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

const CONTACT_COLUMNS = ["Email", "Phone", "City", "State", "ZIP", "County", "Country"];
const PERSONAL_COLUMNS = ["Age", "Gender", "Status Reason"];

/**
 * The same report with only the columns this person may see. Not used before
 * Step 3: until then the member page shows the same details to the same people.
 */
export function limitReport(report: ReportData, can: (permission: Permission) => boolean): ReportData {
  const hidden = new Set([...(can("members:read") ? [] : CONTACT_COLUMNS), ...(can("members:write") ? [] : PERSONAL_COLUMNS), ...(report.metadata.reportType.includes("ATTENDANCE") && !can("attendance:write") ? ["Notes"] : [])]);
  if (!report.columns.some((column) => hidden.has(column))) return report;
  return {
    ...report,
    columns: report.columns.filter((column) => !hidden.has(column)),
    ...(report.pdfColumns ? { pdfColumns: report.pdfColumns.filter((column) => !hidden.has(column)) } : {}),
    rows: report.rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => !hidden.has(column)))),
  };
}

/** Report filters without the ones that would sort people by age or gender. */
export function allowedReportFilters(filters: Record<string, unknown>, can: (permission: Permission) => boolean): Record<string, unknown> {
  if (can("members:write")) return filters;
  const personal = new Set(["gender", "ageMin", "ageMax", "dobStart", "dobEnd"]);
  return Object.fromEntries(Object.entries(filters).filter(([name]) => !personal.has(name)));
}
