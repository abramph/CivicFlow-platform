import { ForbiddenError, requirePermission } from "@/lib/auth-guards";
import { withApiErrorHandling } from "@/lib/api-route";
import { createAuditEvent } from "@/lib/audit";
import { parseJsonBody, ValidationError, z } from "@/lib/validation";
import { inDays, inMoments } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { reportFileRefusal } from "@/lib/reports/report-access";
import { listedReportTypes } from "@/lib/reports/stored-reports";
import { PERSONAL_MEMBER_FIELDS, seesPersonalDetails, visibleAttendance, visibleAuditEvent, visiblePayment, visibleTimeline } from "@/lib/member-visibility";
import { prisma } from "@/lib/prisma";
import { validateReportDateRange } from "@/lib/reports/report-builder";
import type { Prisma } from "@prisma/client";
import { requireRateLimit } from "@/lib/rate-limit";

const createReportExportSchema = z.object({
  reportType: z.string().min(1).max(120),
  outputFormat: z.enum(["preview", "csv", "xlsx", "pdf", "print"]).optional(),
  startDate: z.union([z.string().datetime(), z.literal(""), z.null()]).optional(),
  endDate: z.union([z.string().datetime(), z.literal(""), z.null()]).optional(),
  memberId: z.union([z.string().min(1), z.literal(""), z.null()]).optional(),
  categoryId: z.union([z.string().min(1), z.literal(""), z.null()]).optional(),
  campaignId: z.union([z.string().min(1), z.literal(""), z.null()]).optional(),
  eventId: z.union([z.string().min(1), z.literal(""), z.null()]).optional(),
  meetingId: z.union([z.string().min(1), z.literal(""), z.null()]).optional(),
  status: z.union([z.string().max(120), z.literal(""), z.null()]).optional(),
  filters: z.record(z.string(), z.unknown()).optional(),
});

function parseRange(startDate?: string | null, endDate?: string | null) {
  const start = startDate ? new Date(startDate) : null;
  const end = endDate ? new Date(endDate) : null;
  if (start && end && start > end) throw new ValidationError("Start date must be before end date.");
  return { start, end };
}

export async function GET(request: Request) {
  return withApiErrorHandling(async () => {
    const url = new URL(request.url);
    const reportType = url.searchParams.get("reportType");
    // With a type this answers whole records, more than any page shows.
    const { session, organizationId, role, can } = await requirePermission(reportType ? "reports:export" : "reports:read", "throw");

    if (reportType) {
      const refusal = reportFileRefusal(reportType, role, can);
      if (refusal) throw new ForbiddenError(refusal);
      const omit = seesPersonalDetails(can) ? {} : PERSONAL_MEMBER_FIELDS;
      const range = validateReportDateRange(url.searchParams.get("startDate"), url.searchParams.get("endDate"));
      if (range.error) throw new ValidationError(range.error);
      const timeZone = await getOrganizationTimeZone(organizationId);
      const days = <F extends string>(field: F) => inDays(field, range.start, range.end, timeZone);
      const moments = <F extends string>(field: F) => inMoments(field, range.start, range.end, timeZone);
      const take = 100;
      let rows: unknown[] = [];

      if (reportType === "members") {
        rows = await prisma.orgMember.findMany({ omit, where: { organizationId }, orderBy: [{ lastName: "asc" }, { firstName: "asc" }], take });
      } else if (reportType === "expenditures") {
        rows = await prisma.expenditure.findMany({ where: { organizationId, ...days("date") }, orderBy: { date: "desc" }, take });
      } else if (reportType === "communications" || reportType === "follow-ups") {
        rows = await prisma.communicationLog.findMany({ where: { organizationId, ...(reportType === "follow-ups" ? { followUpRequired: true } : {}), ...moments("communicationDate") }, orderBy: { communicationDate: "desc" }, take });
      } else if (reportType === "communication-campaigns") {
        rows = await prisma.communicationCampaign.findMany({ where: { organizationId, ...moments("createdAt") }, orderBy: { createdAt: "desc" }, take });
      } else if (reportType === "communication-delivery" || reportType === "failed-communications") {
        rows = await prisma.communicationRecipient.findMany({ where: { organizationId, ...(reportType === "failed-communications" ? { deliveryStatus: "FAILED" } : {}), ...moments("createdAt") }, orderBy: { createdAt: "desc" }, take });
      } else if (reportType === "electronic-payment-imports") {
        rows = await prisma.paymentImportBatch.findMany({ where: { organizationId, ...moments("uploadedAt") }, orderBy: { uploadedAt: "desc" }, take });
      } else if (reportType === "reconciliation-pending" || reportType === "posted-electronic-payments") {
        rows = (await prisma.paymentImportItem.findMany({ where: { organizationId, ...(reportType === "reconciliation-pending" ? { verificationStatus: "PENDING_REVIEW" } : { verificationStatus: "POSTED" }), ...days("transactionDate") }, orderBy: { transactionDate: "desc" }, take })).map((row) => visiblePayment(row, can));
      } else if (reportType === "attendance" || reportType === "meeting-attendance" || reportType === "event-attendance") {
        rows = (await prisma.attendanceRecord.findMany({ where: { organizationId, ...moments("meetingDate") }, orderBy: { meetingDate: "desc" }, take })).map((row) => visibleAttendance(row, can));
      } else if (reportType === "member-transitions" || reportType === "status-transitions") {
        rows = visibleTimeline(await prisma.memberTimelineEvent.findMany({ where: { organizationId, ...moments("occurredAt") }, orderBy: { occurredAt: "desc" }, take }), can);
      } else if (reportType === "delinquent-members") {
        rows = await prisma.orgMember.findMany({ omit, where: { organizationId, isDelinquent: true }, orderBy: [{ lastName: "asc" }, { firstName: "asc" }], take });
      } else if (reportType === "inactive-members") {
        rows = await prisma.orgMember.findMany({ omit, where: { organizationId, membershipStatus: { in: ["inactive", "deactivated", "terminated"] } }, orderBy: [{ updatedAt: "desc" }], take });
      } else if (reportType === "dues-aging") {
        rows = await prisma.duesCharge.findMany({ where: { organizationId, status: { in: ["PENDING", "PARTIAL"] }, ...days("dueDate") }, orderBy: { dueDate: "asc" }, take });
      } else if (reportType === "dues-adjustments") {
        rows = await prisma.duesAdjustment.findMany({ where: { organizationId, ...moments("createdAt") }, orderBy: { createdAt: "desc" }, take });
      } else if (reportType === "financial-edits") {
        rows = (await prisma.auditEvent.findMany({ where: { organizationId, resource: { in: ["expenditure", "dues_charge", "dues_payment", "contribution", "contribution_receipt"] }, action: { in: ["update", "void", "correction"] }, ...moments("createdAt") }, orderBy: { createdAt: "desc" }, take })).map((row) => visibleAuditEvent(row, can));
      } else if (reportType === "voided-corrected-transactions") {
        rows = await prisma.expenditure.findMany({ where: { organizationId, OR: [{ voidedAt: { not: null } }, { correctionOfId: { not: null } }, { correctedById: { not: null } }] }, orderBy: { updatedAt: "desc" }, take });
      } else if (reportType.includes("contribution")) {
        rows = await prisma.contribution.findMany({ where: { organizationId, ...days("contributionDate") }, orderBy: { contributionDate: "desc" }, take });
      } else if (reportType.includes("dues-payment")) {
        rows = await prisma.duesPayment.findMany({ where: { organizationId, ...days("paymentDate") }, orderBy: { paymentDate: "desc" }, take });
      } else if (reportType.includes("dues")) {
        rows = await prisma.duesCharge.findMany({ where: { organizationId, ...days("dueDate") }, orderBy: { dueDate: "desc" }, take });
      } else if (reportType.includes("campaign")) {
        rows = await prisma.campaign.findMany({ where: { organizationId }, orderBy: { name: "asc" }, take });
      } else if (reportType.includes("event")) {
        rows = await prisma.event.findMany({ where: { organizationId, ...moments("startAt") }, orderBy: { startAt: "desc" }, take });
      }

      await createAuditEvent({ organizationId, actorUserId: session.userId, actorEmail: session.userEmail, action: "list", entityType: "report_preview", metadata: { reportType, count: rows.length } });
      return Response.json({ ok: true, data: { reportType, rows } });
    }

    const rows = await prisma.reportExport.findMany({
      where: { organizationId, reportType: { in: await listedReportTypes(organizationId, can) } },
      // Not where a file is kept, nor the filters it was made with.
      omit: { fileUrl: true, filters: true, claimId: true },
      orderBy: [{ createdAt: "desc" }],
      take: 200,
    });

    await createAuditEvent({
      organizationId,
      actorUserId: session.userId,
      actorEmail: session.userEmail,
      action: "list",
      entityType: "report_export",
      metadata: { count: rows.length },
    });

    return Response.json({ ok: true, data: rows });
  });
}

export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const rateLimited = await requireRateLimit({
      scope: "api:reports:export",
      request,
      limit: 20,
      windowMs: 60_000,
    });
    if (rateLimited) return rateLimited;

    const { session, organizationId, role, can } = await requirePermission("reports:export", "throw");
    const input = await parseJsonBody(request, createReportExportSchema);
    const refusal = reportFileRefusal(input.reportType, role, can);
    if (refusal) throw new ForbiddenError(refusal);
    const { start, end } = parseRange(input.startDate, input.endDate);
    const filters = {
      ...(input.filters ?? {}),
      startDate: start?.toISOString() ?? null,
      endDate: end?.toISOString() ?? null,
      memberId: input.memberId || null,
      categoryId: input.categoryId || null,
      campaignId: input.campaignId || null,
      eventId: input.eventId || null,
      meetingId: input.meetingId || null,
      status: input.status || null,
    };

    const row = await prisma.reportExport.create({
      data: {
        organizationId,
        reportType: input.reportType,
        outputFormat: input.outputFormat === "preview" ? "csv" : input.outputFormat ?? "csv",
        filters: filters as Prisma.InputJsonValue,
        status: "QUEUED",
        createdByUserId: session.userId,
      },
    });

    await createAuditEvent({
      organizationId,
      actorUserId: session.userId,
      actorEmail: session.userEmail,
      action: "export",
      entityType: "report_export",
      entityId: row.id,
      metadata: {
        reportType: row.reportType,
        outputFormat: row.outputFormat,
        status: row.status,
        filters,
      },
    });

    return Response.json({ ok: true, data: row }, { status: 201 });
  });
}
