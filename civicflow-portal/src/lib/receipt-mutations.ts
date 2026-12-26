import type { ContributionReceipt } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { createAuditEvent } from "@/lib/audit";
import { todayIn } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { generateAndStoreReceiptPdf } from "@/lib/receipt";
import { receiptFileKey, sendReceiptToOwner } from "@/lib/receipt-access";
import { z } from "@/lib/validation";

/**
 * Shared "generate a receipt for a contribution" logic — used by the web
 * /api/receipts route and the mobile admin equivalent. Receipt generation
 * is manually triggered (never automatic on contribution create), and is
 * idempotent per contributionId — a second call for the same contribution
 * returns the existing receipt rather than creating a duplicate, including
 * under a concurrent-request race (P2002 retry).
 */

export const createReceiptSchema = z.object({
  contributionId: z.string().min(1),
  memberId: z.string().min(1).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type CreateReceiptInput = z.infer<typeof createReceiptSchema>;

export interface ReceiptMutationActor {
  userId: string;
  userEmail?: string | null;
}

export type CreateReceiptResult =
  | { ok: true; data: ContributionReceipt; existing?: true }
  | { ok: false; status: number; error: string };

function shortRandom() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let value = "";
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  for (const byte of bytes) {
    value += alphabet[byte % alphabet.length];
  }
  return value;
}

/** One series for gifts and dues, dated by the organization's calendar. */
export async function generateReceiptNumber(organizationId: string) {
  const day = todayIn(await getOrganizationTimeZone(organizationId)).replace(/-/g, "");
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const receiptNumber = `CF-${day}-${shortRandom()}`;
    const existing = await prisma.contributionReceipt.findFirst({ where: { organizationId, receiptNumber }, select: { id: true } });
    const dues = existing ? null : await prisma.duesReceipt.findFirst({ where: { organizationId, receiptNumber }, select: { id: true } });
    if (!existing && !dues) return receiptNumber;
  }
  throw new Error("Unable to generate a unique receipt number. Please try again.");
}

/** Where the file is stored is decided by the server, never by the caller. */
function withoutFileFields(metadata: Record<string, unknown> | undefined): Prisma.InputJsonValue | undefined {
  if (!metadata) return undefined;
  const reserved = ["fileKey", "fileType", "generatedAt", "format"];
  return Object.fromEntries(Object.entries(metadata).filter(([name]) => !reserved.includes(name))) as Prisma.InputJsonValue;
}

function isUniqueConstraintError(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

async function createReceiptWithRetry(input: {
  organizationId: string;
  contributionId: string;
  memberId?: string | null;
  metadata?: Prisma.InputJsonValue;
}): Promise<ContributionReceipt> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      return await prisma.contributionReceipt.create({
        data: {
          organizationId: input.organizationId,
          contributionId: input.contributionId,
          memberId: input.memberId,
          receiptNumber: await generateReceiptNumber(input.organizationId),
          metadata: input.metadata,
        },
      });
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      const existingForContribution = await prisma.contributionReceipt.findFirst({
        where: { organizationId: input.organizationId, contributionId: input.contributionId },
      });
      if (existingForContribution) return existingForContribution;
    }
  }
  throw new Error("Unable to create a unique receipt number. Please try again.");
}

export async function createReceiptForContribution(
  organizationId: string,
  actor: ReceiptMutationActor,
  input: CreateReceiptInput
): Promise<CreateReceiptResult> {
  const contribution = await prisma.contribution.findFirst({ where: { id: input.contributionId, organizationId } });
  if (!contribution) return { ok: false, status: 404, error: "Contribution not found in organization" };

  if (input.memberId) {
    const member = await prisma.orgMember.findFirst({ where: { id: input.memberId, organizationId } });
    if (!member) return { ok: false, status: 404, error: "Member not found in organization" };
    // The receipt is e-mailed to this member, so it must be their gift. A gift
    // that names no member is first credited to one through its own step.
    const credited = contribution.memberId
      ? contribution.memberId === member.id
      : !contribution.guestEmail && Boolean(member.userId) && contribution.contributorUserId === member.userId;
    // Staff have credited it to someone who isn't a member.
    const creditedElsewhere =
      !contribution.memberId &&
      (await prisma.contributionAdjustment.findFirst({
        where: { organizationId, contributionId: contribution.id, kind: "ATTRIBUTION_CORRECTION" },
        select: { id: true },
      }));
    if (!credited || creditedElsewhere) {
      return { ok: false, status: 409, error: "This contribution is not credited to that member." };
    }
  }
  if (contribution.voidedAt) return { ok: false, status: 409, error: "This contribution was voided." };

  const existingReceipt = await prisma.contributionReceipt.findFirst({
    where: { organizationId, contributionId: input.contributionId },
  });
  if (existingReceipt) {
    const receiver = input.memberId ?? contribution.memberId;
    if (existingReceipt.voidedAt || (receiver && existingReceipt.memberId && existingReceipt.memberId !== receiver)) {
      return { ok: false, status: 409, error: "The receipt on file was voided or names another person, so it can't be used for this member." };
    }
    if (receiptFileKey(existingReceipt)) return { ok: true, data: existingReceipt, existing: true };
    // Storing its file failed or was cut short, so it is finished now, by one
    // request at a time.
    const underWay = existingReceipt.deliveryStatus === "NOT_SENT" && Date.now() - existingReceipt.updatedAt.getTime() < 2 * 60_000;
    const claimed =
      !underWay &&
      (await prisma.contributionReceipt.updateMany({
        where: { id: existingReceipt.id, updatedAt: existingReceipt.updatedAt },
        data: { deliveryStatus: "NOT_SENT", errorMessage: null },
      }));
    if (!claimed || claimed.count === 0) {
      return { ok: false, status: 409, error: "This receipt is being made right now. Please try again in a few minutes." };
    }
    return storeAndSend(organizationId, actor, existingReceipt.id);
  }

  let row: ContributionReceipt;
  try {
    row = await createReceiptWithRetry({
      organizationId,
      contributionId: input.contributionId,
      memberId: input.memberId ?? contribution.memberId,
      metadata: withoutFileFields(input.metadata),
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      const existingForContribution = await prisma.contributionReceipt.findFirst({
        where: { organizationId, contributionId: input.contributionId },
      });
      if (existingForContribution) return { ok: true, data: existingForContribution, existing: true };
      return { ok: false, status: 409, error: "A receipt number collision occurred. Please try again." };
    }
    throw error;
  }

  await createAuditEvent({
    organizationId,
    actorUserId: actor.userId,
    actorEmail: actor.userEmail,
    action: "receipt",
    entityType: "contribution_receipt",
    entityId: row.id,
    metadata: { contributionId: row.contributionId, receiptNumber: row.receiptNumber, deliveryStatus: row.deliveryStatus },
  });

  return storeAndSend(organizationId, actor, row.id);
}

/** Without a stored file there is no receipt. An e-mail that fails leaves a receipt marked as such. */
async function storeAndSend(organizationId: string, actor: ReceiptMutationActor, receiptId: string): Promise<CreateReceiptResult> {
  const failed = (event: string, errorMessage: string, error: unknown) => {
    console.error(JSON.stringify({ event, receiptId, reason: error instanceof Error ? error.message : "unknown" }));
    return prisma.contributionReceipt.update({ where: { id: receiptId }, data: { deliveryStatus: "FAILED", errorMessage } });
  };
  let receipt: ContributionReceipt;
  try {
    ({ receipt } = await generateAndStoreReceiptPdf({ organizationId, actorUserId: actor.userId, actorEmail: actor.userEmail ?? undefined, receiptId }));
  } catch (error) {
    await failed("receipt_file_not_stored", "The file could not be stored.", error);
    return { ok: false, status: 502, error: "The receipt's file could not be stored, so no receipt was issued. Please try again." };
  }
  try {
    const delivery = await sendReceiptToOwner({ organizationId, memberId: receipt.memberId, receiptId });
    if (delivery.ok && delivery.sent) receipt = await prisma.contributionReceipt.findUniqueOrThrow({ where: { id: receiptId } });
  } catch (error) {
    receipt = await failed("receipt_email_failed", "The e-mail could not be sent.", error);
  }
  return { ok: true, data: receipt };
}
