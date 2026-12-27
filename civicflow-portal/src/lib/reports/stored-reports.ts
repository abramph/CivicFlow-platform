import { isVolunteerReportType, permissionForVolunteerReportType } from "@/lib/labs/pta/volunteer-hours/reports/dispatch";
import { prisma } from "@/lib/prisma";
import type { Permission, Role } from "@/lib/rbac";
import { canSeeReport, reportFileRefusal } from "@/lib/reports/report-access";

type Can = (permission: Permission) => boolean;

/**
 * Report files made earlier. Such a file holds the same as the report made
 * now, so it asks for the same: being allowed to export is not enough. What
 * counts is what the person may do today, not when the file was ordered.
 */
export async function storedReportAccess(
  organizationId: string,
  reportId: string,
  viewer: { role: Role; can: Can }
): Promise<{ access: "allowed" | "missing" } | { access: "refused"; reason: string; reportType: string } | { access: "allowed"; reportType: string }> {
  const report = await prisma.reportExport.findFirst({ where: { id: reportId, organizationId }, select: { reportType: true } });
  // Volunteer reports have their own address, which knows whether a file holds amounts.
  if (!report || isVolunteerReportType(report.reportType)) return { access: "missing" };
  const reason = reportFileRefusal(report.reportType, viewer.role, viewer.can);
  return reason ? { access: "refused", reason, reportType: report.reportType } : { access: "allowed", reportType: report.reportType };
}

/** Which kinds of stored reports a person finds in the list of this organization. */
export async function listedReportTypes(organizationId: string, can: Can): Promise<string[]> {
  const kinds = await prisma.reportExport.findMany({ where: { organizationId }, distinct: ["reportType"], select: { reportType: true } });
  return kinds.map(({ reportType }) => reportType).filter((type) => (isVolunteerReportType(type) ? can(permissionForVolunteerReportType(type)) : canSeeReport(type, can)));
}
