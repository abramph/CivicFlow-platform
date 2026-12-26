/**
 * THE rule for what a gift is worth to the organization, used by statements,
 * totals and reports: `amount`, less the refunds the provider confirmed, never
 * below zero; nothing once it is voided or lost in a dispute with the bank.
 *
 *  - A refund can also return the processing-cost coverage, which is not part
 *    of `amount`: 100 given, 103 charged, 103 refunded leaves 0, not -3.
 *  - A refund still under way doesn't count (it isn't in `refundedAmount`).
 *  - A dispute that isn't decided doesn't count; it is only shown.
 *
 * `amount` itself never changes, so a list of single gifts shows it as given
 * with the refund next to it; totals are net.
 */
export type GiftMoney = {
  amount: unknown;
  refundedAmount?: unknown;
  providerDisputeStatus?: string | null;
  voidedAt?: Date | string | null;
};

/** What a query must read for this rule. */
export const giftMoneySelect = { amount: true, refundedAmount: true, providerDisputeStatus: true, voidedAt: true } as const;

export const toCents = (value: unknown) => Math.round(Number(value ?? 0) * 100);

/** The part of `amount` the organization no longer has. */
export function goneCents(gift: GiftMoney): number {
  const given = Math.max(0, toCents(gift.amount));
  if (gift.voidedAt || gift.providerDisputeStatus === "lost") return given;
  return Math.min(given, Math.max(0, toCents(gift.refundedAmount)));
}

export const netGiftCents = (gift: GiftMoney) => toCents(gift.amount) - goneCents(gift);
export const netGift = (gift: GiftMoney) => netGiftCents(gift) / 100;
export const sumNetGifts = (gifts: GiftMoney[]) => gifts.reduce((sum, gift) => sum + netGiftCents(gift), 0) / 100;

/** The refund to show beside a gift, or null when nothing was returned. */
export function refundShown(gift: { refundedAmount?: unknown }): number | null {
  const refunded = toCents(gift.refundedAmount);
  return refunded > 0 ? refunded / 100 : null;
}

/** The dispute to show beside a gift, or null when there is none or it was won. */
export function disputeShown(status: string | null | undefined): "lost" | "open" | null {
  if (!status || status === "won" || status === "warning_closed") return null;
  return status === "lost" ? "lost" : "open";
}
