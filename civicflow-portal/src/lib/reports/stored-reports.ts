import { createAuditEvent } from "@/lib/audit";
import { isVolunteerReportType, permissionForVolunteerReportType } from "@/lib/labs/pta/volunteer-hours/reports/dispatch";
import { prisma } from "@/lib/prisma";
import type { Permission, Role } from "@/lib/rbac";
import { REPORT_DENIED, canSeeReport, reportFileRefusal } from "@/lib/reports/report-access";

type Can = (permission: Permission) => boolean;

/**
 * Report files made earlier. Such a file holds the same as the report made
 * now, so it asks for the same: being allowed to export is not enough. What
 * counts is what the person may do today, not when the file was ordered.
 * A refusal is recorded here, so no address can forget it.
 */
export async function storedReportAccess(
  organizationId: string,
  reportId: string,
  viewer: { role: Role; can: Can; session: { userId: string; userEmail?: string | null } },
  attempt: "download" | "list" | "upload" | "change" | "delete"
): Promise<{ access: "missing" } | { access: "refused"; reason: string; reportType: string } | { access: "allowed"; reportType: string }> {
  const report = await prisma.reportExport.findFirst({ where: { id: reportId, organizationId }, select: { reportType: true } });
  // Volunteer reports have their own address, which knows whether a file holds amounts.
  if (!report || isVolunteerReportType(report.reportType)) return { access: "missing" };
  const reason = viewer.can("reports:export") ? reportFileRefusal(report.reportType, viewer.role, viewer.can) : REPORT_DENIED;
  if (!reason) return { access: "allowed", reportType: report.reportType };
  await createAuditEvent({ organizationId, actorUserId: viewer.session.userId, actorEmail: viewer.session.userEmail, action: `report_export.${attempt}_refused`, entityType: "report_export", entityId: reportId, metadata: { reportType: report.reportType } });
  return { access: "refused", reason, reportType: report.reportType };
}

/** Which kinds of stored reports a person finds in the list of this organization. */
export async function listedReportTypes(organizationId: string, can: Can): Promise<string[]> {
  const kinds = await prisma.reportExport.findMany({ where: { organizationId }, distinct: ["reportType"], select: { reportType: true } });
  return kinds.map(({ reportType }) => reportType).filter((type) => (isVolunteerReportType(type) ? can(permissionForVolunteerReportType(type)) : canSeeReport(type, can)));
}
