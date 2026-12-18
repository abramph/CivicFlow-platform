import type { PaymentImportSourceType, Prisma } from "@prisma/client";
import { requirePermission } from "@/lib/auth-guards";
import { withApiErrorHandling } from "@/lib/api-route";
import { createAuditEvent } from "@/lib/audit";
import { buildPaymentImportItemData, parsePaymentCsv } from "@/lib/payment-reconciliation";
import { prisma } from "@/lib/prisma";
import { entryLock } from "@/lib/payments/duplicate-entry";
import { requireRateLimit } from "@/lib/rate-limit";
import { parseJsonBody, z } from "@/lib/validation";

const sourceTypes = ["ZELLE", "CASH_APP", "VENMO", "PAYPAL", "STRIPE", "BANK", "MANUAL_CSV", "PAYROLL_CHECKOFF", "OTHER"] as const;

/** Years of bank statements. Every row is looked up in the database. */
const MAX_CSV_TEXT_LENGTH = 2 * 1024 * 1024;

const createImportSchema = z.object({
  sourceType: z.enum(sourceTypes),
  fileName: z.union([z.string().max(255), z.literal(""), z.null()]).optional(),
  csvText: z.string().min(1).max(MAX_CSV_TEXT_LENGTH, "CSV text is too large (max 2 MB)"),
  notes: z.union([z.string().max(2000), z.literal(""), z.null()]).optional(),
});

function text(value: string | null | undefined) {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed || null;
}

export async function GET() {
  return withApiErrorHandling(async () => {
    const { organizationId } = await requirePermission("dues:read", "throw");
    const rows = await prisma.paymentImportBatch.findMany({
      where: { organizationId },
      orderBy: { uploadedAt: "desc" },
      include: { _count: { select: { items: true } } },
      take: 100,
    });
    return Response.json({ ok: true, data: rows });
  });
}

export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const rateLimited = await requireRateLimit({ scope: "api:payments:imports", request, limit: 10, windowMs: 60_000 });
    if (rateLimited) return rateLimited;

    const { session, organizationId } = await requirePermission("dues:write", "throw");
    const input = await parseJsonBody(request, createImportSchema, 2 * MAX_CSV_TEXT_LENGTH);
    const parsedRows = parsePaymentCsv(input.csvText);
    if (parsedRows.length === 0) {
      return Response.json({ ok: false, error: "CSV did not contain any payment rows." }, { status: 400 });
    }

    const batch = await prisma.paymentImportBatch.create({
      data: {
        organizationId,
        sourceType: input.sourceType,
        fileName: text(input.fileName),
        status: "UPLOADED",
        uploadedByUserId: session.userId,
        notes: text(input.notes),
      },
    });

    const itemData: Array<Awaited<ReturnType<typeof buildPaymentImportItemData>> & { organizationId: string; batchId: string }> = [];
    for (const row of parsedRows) {
      const data = await buildPaymentImportItemData(organizationId, input.sourceType as PaymentImportSourceType, row);
      if (!Number.isFinite(data.amount) || data.amount <= 0) continue;
      itemData.push({
        ...data,
        organizationId,
        batchId: batch.id,
        rawData: data.rawData as Prisma.InputJsonValue,
      });
    }

    // Fault 12: importing the same file again must not add its payments a
    // second time. A row with a transaction id is found by that id (the
    // unique key). A row without one is compared by its content: if the
    // organization already has as many identical rows as this file holds,
    // they are the same payments. Identical rows within one file stay
    // separate payments. Imports of one organization and source run one at a
    // time, so two uploads of the same file can't both pass this check.
    let alreadyImported = 0;
    await prisma.$transaction(
      async (tx) => {
        await entryLock(tx, `payment-import:${organizationId}:${input.sourceType}`);
        const inFile = new Map<string, number>();
        for (const data of itemData) {
          if (data.externalTransactionId) {
            const key = { organizationId, sourceType: data.sourceType, externalTransactionId: data.externalTransactionId };
            const existing = await tx.paymentImportItem.findUnique({ where: { organizationId_sourceType_externalTransactionId: key }, select: { id: true } });
            if (existing) {
              alreadyImported += 1;
              continue;
            }
            await tx.paymentImportItem.upsert({ where: { organizationId_sourceType_externalTransactionId: key }, update: {}, create: data });
            continue;
          }
          const same = {
            organizationId,
            sourceType: data.sourceType,
            externalTransactionId: null,
            transactionDate: data.transactionDate,
            amount: data.amount,
            payerName: data.payerName,
            payerEmail: data.payerEmail,
            payerPhone: data.payerPhone,
            memo: data.memo,
          };
          const fingerprint = JSON.stringify([data.transactionDate.toISOString(), data.amount, data.payerName, data.payerEmail, data.payerPhone, data.memo]);
          const occurrence = (inFile.get(fingerprint) ?? 0) + 1;
          inFile.set(fingerprint, occurrence);
          const earlier = await tx.paymentImportItem.count({ where: { ...same, batchId: { not: batch.id } } });
          if (earlier >= occurrence) {
            alreadyImported += 1;
            continue;
          }
          // As before: a key no other row has, and the row is stored without an id.
          await tx.paymentImportItem.upsert({
            where: { organizationId_sourceType_externalTransactionId: { organizationId, sourceType: data.sourceType, externalTransactionId: `NO_ID_${batch.id}_${itemData.indexOf(data)}` } },
            update: {},
            create: data,
          });
        }
      },
      { timeout: 120_000, maxWait: 30_000 }
    );

    const updated = await prisma.paymentImportBatch.update({
      where: { id: batch.id },
      data: { status: "PARSED", processedAt: new Date() },
      include: { _count: { select: { items: true } } },
    });

    await createAuditEvent({
      organizationId,
      actorUserId: session.userId,
      actorEmail: session.userEmail,
      action: "payment_import.create",
      entityType: "payment_import_batch",
      entityId: batch.id,
      metadata: { sourceType: batch.sourceType, itemCount: itemData.length - alreadyImported, alreadyImported, fileName: batch.fileName },
    });

    return Response.json({ ok: true, data: updated, alreadyImported }, { status: 201 });
  });
}
