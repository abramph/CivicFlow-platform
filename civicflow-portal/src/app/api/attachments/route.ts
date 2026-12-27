import { createAuditEvent } from "@/lib/audit";
import {
  attachmentPermission,
  attachmentPrefix,
  isAllowedAttachmentContentType,
  isAttachmentEntityType,
  maxAttachmentBytes,
  verifyAttachmentEntity,
  verifyAttachmentOwnership,
} from "@/lib/attachments";
import { withApiErrorHandling } from "@/lib/api-route";
import { requireOrganization, requirePermission } from "@/lib/auth-guards";
import { prisma } from "@/lib/prisma";
import { storedReportAccess } from "@/lib/reports/stored-reports";
import { withUpload } from "@/lib/uploads/read-upload";
import { buildSafeObjectKey, uploadBufferToSpaces } from "@/lib/storage";

function textValue(value: FormDataEntryValue | null) {
  return typeof value === "string" ? value.trim() : "";
}

export async function GET(request: Request) {
  return withApiErrorHandling(async () => {
    const { searchParams } = new URL(request.url);
    const entityType = searchParams.get("entityType");
    const entityId = searchParams.get("entityId") ?? "";
    if (!isAttachmentEntityType(entityType)) {
      return Response.json({ ok: false, error: "Invalid attachment entity type." }, { status: 400 });
    }

    const viewer = await requireOrganization("throw");
    if (entityType === "REPORT_EXPORT" && (await storedReportAccess(viewer.organizationId, entityId, viewer, "list")).access !== "allowed") {
      return Response.json({ ok: false, error: "Attachment entity not found in organization." }, { status: 404 });
    }
    const { organizationId, session, can } = await requirePermission(attachmentPermission(entityType, "read"), "throw");
    if (!(await verifyAttachmentEntity(organizationId, entityType, entityId))) {
      return Response.json({ ok: false, error: "Attachment entity not found in organization." }, { status: 404 });
    }
    if (!(await verifyAttachmentOwnership(organizationId, entityType, entityId, { userId: session.userId, canManage: can("reimbursements:manage") }))) {
      return Response.json({ ok: false, error: "Attachment entity not found in organization." }, { status: 404 });
    }

    // Optional purpose filter (PTA-D follow-up): the Document Center shows
    // one entityId across many folder tabs, so listing must be able to
    // scope to a folder. Only applied when the caller asks — existing
    // single-purpose surfaces keep seeing every row for their entity.
    const purpose = searchParams.get("purpose");
    const rows = await prisma.attachment.findMany({
      where: { organizationId, entityType, entityId, deletedAt: null, ...(purpose ? { purpose } : {}) },
      orderBy: [{ uploadedAt: "desc" }],
      take: 200,
    });

    return Response.json({ ok: true, data: rows });
  });
}

export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    // Which permission is needed depends on the form, but nobody signed out gets it read.
    const viewer = await requireOrganization("throw");
    return withUpload(request, { maxFileBytes: maxAttachmentBytes, caller: viewer.organizationId }, async (formData) => {
      const entityType = textValue(formData.get("entityType"));
      const entityId = textValue(formData.get("entityId"));
      const purpose = textValue(formData.get("purpose")) || null;
      const title = textValue(formData.get("title")) || null;
      const description = textValue(formData.get("description")) || null;
      const file = formData.get("file");

      if (!isAttachmentEntityType(entityType)) {
        return Response.json({ ok: false, error: "Invalid attachment entity type." }, { status: 400 });
      }
      if (!(file instanceof File)) {
        return Response.json({ ok: false, error: "Choose a file to upload." }, { status: 400 });
      }
      if (file.size <= 0) {
        return Response.json({ ok: false, error: "The selected file is empty." }, { status: 400 });
      }
      if (file.size > maxAttachmentBytes) {
        return Response.json({ ok: false, error: "Attachment exceeds the 15 MB upload limit." }, { status: 413 });
      }
      if (!isAllowedAttachmentContentType(entityType, file.type || "application/octet-stream")) {
        return Response.json({ ok: false, error: "That file type isn't accepted here. Upload a PDF, JPEG, PNG, or HEIC/HEIF file." }, { status: 415 });
      }

      if (entityType === "REPORT_EXPORT" && (await storedReportAccess(viewer.organizationId, entityId, viewer, "upload")).access !== "allowed") {
        return Response.json({ ok: false, error: "Attachment entity not found in organization." }, { status: 404 });
      }
      const { session, organizationId, can } = await requirePermission(attachmentPermission(entityType, "write"), "throw");
      if (!(await verifyAttachmentEntity(organizationId, entityType, entityId))) {
        return Response.json({ ok: false, error: "Attachment entity not found in organization." }, { status: 404 });
      }
      if (!(await verifyAttachmentOwnership(organizationId, entityType, entityId, { userId: session.userId, canManage: can("reimbursements:manage") }))) {
        return Response.json({ ok: false, error: "Attachment entity not found in organization." }, { status: 404 });
      }

      const buffer = Buffer.from(await file.arrayBuffer());
      const objectKey = buildSafeObjectKey(attachmentPrefix(organizationId, entityType, entityId), file.name);
      await uploadBufferToSpaces({
        key: objectKey,
        buffer,
        contentType: file.type || "application/octet-stream",
        metadata: {
          organizationId,
          entityType,
          entityId,
          uploadedByUserId: session.userId,
        },
      });

      const row = await prisma.attachment.create({
        data: {
          organizationId,
          entityType,
          entityId,
          purpose,
          fileName: file.name,
          contentType: file.type || "application/octet-stream",
          byteSize: file.size,
          objectKey,
          title,
          description,
          uploadedByUserId: session.userId,
        },
      });

      if (entityType === "ORGANIZATION" && purpose === "LOGO") {
        await prisma.organization.update({
          where: { id: organizationId },
          data: { logoUrl: `/api/attachments/${row.id}/download` },
        });
      }

      await createAuditEvent({
        organizationId,
        actorUserId: session.userId,
        actorEmail: session.userEmail,
        action: "attachment.create",
        entityType: "attachment",
        entityId: row.id,
        metadata: { attachmentEntityType: entityType, attachmentEntityId: entityId, fileName: row.fileName, byteSize: row.byteSize, purpose },
      });

      return Response.json({ ok: true, data: row }, { status: 201 });
    });
  });
}
