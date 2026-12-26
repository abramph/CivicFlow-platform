import type { Contribution, Prisma } from "@prisma/client";

/**
 * A gift whose money came back, or may still come back, keeps its amount and
 * day and stays in the books: every returned amount is an entry of its own that
 * belongs to it (money-moves.ts). Taking such a gift out, whether by voiding or
 * by replacing it, would take the refund out of past reports as well.
 *
 * Whoever changes a gift's money, or takes it out, asks here, inside a
 * transaction: the row stays locked, so no refund can arrive in between.
 */
export async function lockGift(tx: Prisma.TransactionClient, organizationId: string, id: string): Promise<(Contribution & { refusal: string | null }) | null> {
  await tx.$executeRaw`SELECT id FROM "Contribution" WHERE id = ${id} AND "organizationId" = ${organizationId} FOR UPDATE`;
  const gift = await tx.contribution.findFirst({ where: { id, organizationId } });
  if (!gift) return null;
  const refunded = Number(gift.refundedAmount ?? 0) > 0 || (await tx.contributionRefundEvent.count({ where: { contributionId: id } })) > 0;
  const refusal = refunded
    ? "This gift has a refund on record, so its amount and date stay, and it can't be voided or replaced. The gift and its refund both stay in the books. If more was given than recorded, record the rest as a gift of its own."
    : gift.providerDisputeStatus
      ? "This payment was disputed with the bank, so its amount and date stay, and it can't be voided or replaced."
      : null;
  return { ...gift, refusal };
}
