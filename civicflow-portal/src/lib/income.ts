import type { Prisma } from "@prisma/client";
import { addDays, addYears, calendarDay, inDays, inMoments, todayIn } from "@/lib/calendar-dates";
import { toCents } from "@/lib/dues-money";
import { totalNetGifts } from "@/lib/giving/gift-totals";
import { type DayRange, type Move, correctionMoves, isInRange } from "@/lib/money-moves";
import { prisma } from "@/lib/prisma";

export type { DayRange } from "@/lib/money-moves";

/**
 * THE definition of income, used by the dashboards, the Treasurer overview,
 * the Report Center and the mobile summary:
 *
 *   money received in the period, less refunds, reversals and lost disputes
 *   of the period, whenever the payment was made; voided entries left out.
 *
 * It has three parts, always shown separately: dues, gifts and volunteer
 * buyouts. money-moves.ts says when returned money counts.
 */
export type Income = { duesCents: number; giftsCents: number; buyoutCents: number; totalCents: number };

const correctionSelect = {
  kind: true, amount: true, effectiveDate: true, reference: true, providerObjectId: true, withdrawnAt: true,
  replacementPayment: { select: { amount: true, reference: true, voidedAt: true } },
} satisfies Prisma.DuesPaymentCorrectionSelect;
const correctionsIn = (where: Prisma.DuesPaymentWhereInput, range: DayRange): Prisma.DuesPaymentCorrectionWhereInput => ({
  duesPayment: { ...where, voidedAt: null },
  // Prisma skips an empty condition inside OR, so without days there must be no OR.
  ...(range.from || range.to ? { OR: [inDays("effectiveDate", range.from, range.to, range.timeZone), { withdrawnAt: { not: null } }] } : {}),
});
/** Payments that count on their own day: not the ones typed again in a correction. */
const paidIn = (where: Prisma.DuesPaymentWhereInput, range: DayRange): Prisma.DuesPaymentWhereInput => ({
  AND: [{ ...where, voidedAt: null, replacementFor: null }, inDays("paymentDate", range.from, range.to, range.timeZone)],
});

/** Dues received, less what went back. Never put paymentDate in `where` for a period; give the range. */
export async function receivedDuesCents(where: Prisma.DuesPaymentWhereInput, range?: DayRange): Promise<number> {
  if (!range) {
    const { _sum } = await prisma.duesPayment.aggregate({ where: { ...where, voidedAt: null }, _sum: { amount: true, returnedAmount: true } });
    return toCents(_sum.amount) - toCents(_sum.returnedAmount);
  }
  const [paid, corrections] = await Promise.all([
    prisma.duesPayment.aggregate({ where: paidIn(where, range), _sum: { amount: true } }),
    prisma.duesPaymentCorrection.findMany({ where: correctionsIn(where, range), select: correctionSelect }),
  ]);
  const moves = corrections.flatMap((correction) => correctionMoves(correction, range.timeZone)).filter((move) => isInRange(move.day, range));
  return toCents(paid._sum.amount) + moves.reduce((sum, move) => sum + move.cents, 0);
}

const paymentSelect = {
  id: true, amount: true, paymentDate: true, method: true, reference: true,
  member: { select: { firstName: true, lastName: true, preferredName: true, email: true, phone: true } },
  duesCharge: { select: { amountDue: true, status: true, periodStart: true, periodEnd: true } },
  duesAccount: { select: { name: true } },
} satisfies Prisma.DuesPaymentSelect;
export type DuesLine = { payment: Prisma.DuesPaymentGetPayload<{ select: typeof paymentSelect }>; day: string; cents: number; move: Move | null };

/** A period entry by entry, newest first: payments (`move` is null) and returns. They add up to receivedDuesCents. */
export async function duesLines(where: Prisma.DuesPaymentWhereInput, range: DayRange): Promise<DuesLine[]> {
  const [payments, corrections] = await Promise.all([
    prisma.duesPayment.findMany({ where: paidIn(where, range), select: paymentSelect }),
    prisma.duesPaymentCorrection.findMany({ where: correctionsIn(where, range), select: { ...correctionSelect, duesPayment: { select: paymentSelect } } }),
  ]);
  return [
    ...payments.map((payment) => ({ payment, day: calendarDay(payment.paymentDate, range.timeZone), cents: toCents(payment.amount), move: null })),
    ...corrections.flatMap((correction) =>
      correctionMoves(correction, range.timeZone).filter((move) => isInRange(move.day, range)).map((move) => ({ payment: correction.duesPayment, day: move.day, cents: move.cents, move }))
    ),
  ].sort((a, b) => b.day.localeCompare(a.day));
}

export async function spentCents(where: Prisma.ExpenditureWhereInput): Promise<number> {
  return toCents((await prisma.expenditure.aggregate({ where: { ...where, voidedAt: null }, _sum: { amount: true } }))._sum.amount);
}

/** Hours that families bought out, and assessments they paid. */
export async function buyoutIncomeCents(organizationId: string, { from, to, timeZone }: DayRange): Promise<number> {
  const [purchases, refunds, refunded, charges] = await Promise.all([
    prisma.ptaVolunteerBuyoutPurchase.aggregate({
      where: { organizationId, status: { in: ["COMPLETED", "REFUNDED"] }, ...inMoments("completedAt", from, to, timeZone) },
      _sum: { totalCents: true },
    }),
    prisma.ptaVolunteerLedgerEntry.findMany({
      where: { organizationId, entryType: "REFUND", sourceType: "buyoutPurchaseRefundPayment" },
      select: { amountCents: true, effectiveDate: true, reversalOf: { select: { sourceId: true } } },
    }),
    prisma.ptaVolunteerBuyoutPurchase.findMany({
      where: { organizationId, status: { in: ["COMPLETED", "REFUNDED"] }, refundedAmountCents: { gt: 0 } },
      select: { id: true, refundedAmountCents: true, updatedAt: true },
    }),
    // Nothing in Unestra refunds an assessment.
    prisma.ptaVolunteerAssessmentCharge.aggregate({
      where: { organizationId, status: { not: "VOID" }, ...inMoments("paidAt", from, to, timeZone) },
      _sum: { amountPaidCents: true, refundedCents: true },
    }),
  ]);
  const within = (at: Date) => isInRange(calendarDay(at, timeZone), { from, to, timeZone });
  let refundCents = 0;
  for (const purchase of refunded) {
    const own = refunds.filter((entry) => entry.reversalOf?.sourceId === purchase.id);
    for (const entry of own) if (within(entry.effectiveDate)) refundCents += entry.amountCents ?? 0;
    // A refund that is set aside but not settled yet counts from when it was asked for.
    const open = purchase.refundedAmountCents - own.reduce((sum, entry) => sum + (entry.amountCents ?? 0), 0);
    if (open > 0 && within(purchase.updatedAt)) refundCents += open;
  }
  return (purchases._sum.totalCents ?? 0) - refundCents + (charges._sum.amountPaidCents ?? 0) - (charges._sum.refundedCents ?? 0);
}

export async function getIncome(organizationId: string, range: DayRange): Promise<Income> {
  const [duesCents, gifts, buyoutCents] = await Promise.all([
    receivedDuesCents({ organizationId }, range),
    totalNetGifts({ organizationId }, range),
    buyoutIncomeCents(organizationId, range),
  ]);
  const giftsCents = toCents(gifts);
  return { duesCents, giftsCents, buyoutCents, totalCents: duesCents + giftsCents + buyoutCents };
}

/** The first and last day of the fiscal year that is running now. */
export function currentFiscalYear(fiscalYearStartMonth: number, timeZone: string, now = new Date()): { firstDay: string; lastDay: string } {
  const month = Math.min(12, Math.max(1, Math.trunc(fiscalYearStartMonth || 1)));
  const today = todayIn(timeZone, now);
  const start = `${today.slice(0, 4)}-${String(month).padStart(2, "0")}-01`;
  const firstDay = start <= today ? start : addYears(start, -1);
  return { firstDay, lastDay: addDays(addYears(firstDay, 1), -1) };
}
