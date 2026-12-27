import { NextResponse } from "next/server";
import { createAuditEvent } from "@/lib/audit";
import { attachmentPermission, verifyAttachmentOwnership } from "@/lib/attachments";
import { withApiErrorHandling } from "@/lib/api-route";
import { requireOrganization, requirePermission } from "@/lib/auth-guards";
import { prisma } from "@/lib/prisma";
import { storedReportAccess } from "@/lib/reports/stored-reports";
import { getSignedObjectUrl } from "@/lib/storage";

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiErrorHandling(async () => {
    const { id } = await params;
    // Before looking anything up: a stranger must not learn which files exist.
    await requireOrganization("throw");
    const existing = await prisma.attachment.findFirst({
      where: { id, deletedAt: null },
      select: { organizationId: true, entityType: true, entityId: true, objectKey: true },
    });
    if (!existing) return NextResponse.json({ ok: false, error: "Attachment not found." }, { status: 404 });

    const { organizationId, session, role, can } = await requirePermission(attachmentPermission(existing.entityType, "read"), "throw");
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
      const stored = await storedReportAccess(organizationId, existing.entityId, { role, can });
      if (!("reportType" in stored)) return NextResponse.json({ ok: false, error: "Attachment not found." }, { status: 404 });
      const allowed = stored.access === "allowed";
      await createAuditEvent({ organizationId, actorUserId: session.userId, actorEmail: session.userEmail, action: allowed ? "report_export.downloaded" : "report_export.download_refused", entityType: "report_export", entityId: existing.entityId, metadata: { reportType: stored.reportType } });
      if (stored.access === "refused") return NextResponse.json({ ok: false, error: stored.reason }, { status: 403 });
    }

    const url = await getSignedObjectUrl(existing.objectKey, 300);
    return NextResponse.redirect(url);
  });
}
