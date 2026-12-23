import { calendarDay, momentDay } from "@/lib/calendar-dates";
import { type GiftMoney, toCents } from "@/lib/giving/net-gift";

/**
 * THE rule for WHEN returned money counts, used by every total and report for
 * a period:
 *
 *   A payment counts on its own day, in full, for good. Money that goes back
 *   is a separate entry on the day it went back: a refund, a reversal, a lost
 *   dispute. A refund the bank rejects later is one more entry on that later
 *   day. So a report on a past period never changes because of a refund.
 *
 * What a single payment is worth now is another question (net-gift.ts,
 * dues-money.ts), and so is a giver's statement (giving/statements.ts), which
 * is about the gifts of a year, whenever they were refunded.
 *
 * Without a database, so that reports and tests share it.
 */
export type DayRange = { from?: string | null; to?: string | null; timeZone: string };

export type MoveKind = "REFUND" | "REFUND_FAILED" | "DISPUTE" | "REVERSAL" | "CORRECTED_ENTRY" | "WITHDRAWN";
export const MOVE_LABEL: Record<MoveKind, string> = {
  REFUND: "Refund",
  REFUND_FAILED: "Refund failed",
  DISPUTE: "Lost dispute",
  REVERSAL: "Reversal",
  CORRECTED_ENTRY: "Corrected entry",
  WITHDRAWN: "Return withdrawn",
};

/** `cents` as income sees it: below zero when money left. */
export type Move = { day: string; cents: number; kind: MoveKind; reference: string | null };

/** Stripe's id of a refund, or how else it went back. */
export const refundReference = (move: Move | null) => (!move?.reference ? "" : move.reference.startsWith("offline:") ? "Paid back by hand" : move.reference);

export const isInRange = (day: string, { from, to }: DayRange) => (!from || day >= from) && (!to || day <= to);

export type ReturnedGift = GiftMoney & {
  contributionDate: Date;
  refundedAt: Date | null;
  disputeLostOn: Date | null;
  refundEvents: { amountCents: number; status: string; providerRefundId: string; refundedOn: Date | null; failedOn: Date | null; createdAt: Date }[];
};

/**
 * What a gift lost, entry by entry. They always add up to goneCents: a refund
 * can include the processing-cost coverage, which was never part of the gift.
 */
export function giftMoves(gift: ReturnedGift, timeZone: string): Move[] {
  if (gift.voidedAt) return [];
  const given = Math.max(0, toCents(gift.amount));
  const entries = gift.refundEvents
    .filter((event) => event.status === "succeeded" || event.failedOn)
    .flatMap((event) => {
      const refund = { day: calendarDay(event.refundedOn ?? event.createdAt, timeZone), cents: event.amountCents, kind: "REFUND" as MoveKind, reference: event.providerRefundId };
      return event.failedOn ? [refund, { ...refund, day: calendarDay(event.failedOn, timeZone), cents: -event.amountCents, kind: "REFUND_FAILED" as MoveKind }] : [refund];
    })
    .sort((a, b) => a.day.localeCompare(b.day));
  // Refunds from before single refunds were kept are only in the total.
  const listed = entries.reduce((sum, entry) => sum + entry.cents, 0);
  const older = toCents(gift.refundedAmount) - listed;
  if (older > 0) {
    const day = entries[0]?.day ?? calendarDay(gift.refundedAt ?? gift.contributionDate, timeZone);
    entries.unshift({ day, cents: older, kind: "REFUND", reference: "" });
  }

  const moves: Move[] = [];
  let refunded = 0;
  let gone = 0;
  for (const entry of entries) {
    refunded += entry.cents;
    const next = Math.min(given, Math.max(0, refunded));
    if (next !== gone) moves.push({ ...entry, cents: gone - next });
    gone = next;
  }
  if (gift.providerDisputeStatus === "lost" && gone < given) {
    moves.push({ day: calendarDay(gift.disputeLostOn ?? gift.contributionDate, timeZone), cents: gone - given, kind: "DISPUTE", reference: null });
  }
  return moves;
}

export type DuesCorrection = {
  kind: "REVERSAL" | "REFUND" | "DISPUTE";
  amount: unknown;
  effectiveDate: Date;
  reference: string | null;
  providerObjectId: string | null;
  withdrawnAt: Date | null;
  replacementPayment: { amount: unknown; reference: string | null; voidedAt: Date | null } | null;
};

/**
 * The entries of one correction. A corrected entry (the payment typed again)
 * counts on the day of the correction, together with the reversal, although it
 * carries the day the money really came: otherwise a past month would change.
 */
export function correctionMoves(correction: DuesCorrection, timeZone: string): Move[] {
  const day = calendarDay(correction.effectiveDate, timeZone);
  const cents = toCents(correction.amount);
  const reference = correction.reference ?? correction.providerObjectId;
  const moves: Move[] = [{ day, cents: -cents, kind: correction.kind, reference }];
  if (correction.withdrawnAt) moves.push({ day: momentDay(correction.withdrawnAt, timeZone), cents, kind: "WITHDRAWN", reference });
  const next = correction.replacementPayment;
  if (next && !next.voidedAt) moves.push({ day, cents: toCents(next.amount), kind: "CORRECTED_ENTRY", reference: next.reference });
  return moves;
}
