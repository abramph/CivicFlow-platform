import { NextResponse } from "next/server";
import { createAuditEvent } from "@/lib/audit";
import { isVolunteerReportType } from "@/lib/labs/pta/volunteer-hours/reports/dispatch";
import { attachmentPermission, verifyAttachmentOwnership } from "@/lib/attachments";
import { withApiErrorHandling } from "@/lib/api-route";
import { requirePermission } from "@/lib/auth-guards";
import { prisma } from "@/lib/prisma";
import { getSignedObjectUrl } from "@/lib/storage";

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiErrorHandling(async () => {
    const { id } = await params;
    const existing = await prisma.attachment.findFirst({
      where: { id, deletedAt: null },
      select: { organizationId: true, entityType: true, entityId: true, objectKey: true },
    });
    if (!existing) return NextResponse.json({ ok: false, error: "Attachment not found." }, { status: 404 });

    const { organizationId, session, can } = await requirePermission(attachmentPermission(existing.entityType, "read"), "throw");
    if (organizationId !== existing.organizationId) {
      return NextResponse.json({ ok: false, error: "Attachment not found." }, { status: 404 });
    }
    if (
      !(await verifyAttachmentOwnership(organizationId, existing.entityType, existing.entityId, {
        userId: session.userId,
        canManage: can("reimbursements:manage"),
      }))
    ) {
      return NextResponse.json({ ok: false, error: "Attachment not found." }, { status: 404 });
    }

    if (existing.entityType === "REPORT_EXPORT") {
      const report = await prisma.reportExport.findFirst({ where: { id: existing.entityId, organizationId }, select: { reportType: true } });
      // Volunteer reports have their own address, which knows whether a file holds amounts.
      if (!report || isVolunteerReportType(report.reportType)) {
        return NextResponse.json({ ok: false, error: "Attachment not found." }, { status: 404 });
      }
      await createAuditEvent({ organizationId, actorUserId: session.userId, actorEmail: session.userEmail, action: "report_export.downloaded", entityType: "report_export", entityId: existing.entityId, metadata: { reportType: report.reportType } });
    }

    const url = await getSignedObjectUrl(existing.objectKey, 300);
    return NextResponse.redirect(url);
  });
}
