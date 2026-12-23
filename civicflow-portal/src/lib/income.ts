import type { Prisma } from "@prisma/client";
import { addDays, addYears, inDays, inMoments, todayIn } from "@/lib/calendar-dates";
import { toCents } from "@/lib/dues-money";
import { totalNetGifts } from "@/lib/giving/gift-totals";
import { prisma } from "@/lib/prisma";

/**
 * THE definition of income, used by the dashboards, the Treasurer overview,
 * the Report Center and the mobile summary:
 *
 *   money received, less refunds, reversals and lost disputes; voided entries
 *   left out.
 *
 * It has three parts, always shown separately: dues (dues-money.ts), gifts
 * (giving/net-gift.ts) and volunteer buyouts. A refund lowers the income of
 * the day the money was first received, the same for dues and gifts.
 */
export type Income = { duesCents: number; giftsCents: number; buyoutCents: number; totalCents: number };
export type DayRange = { from?: string | null; to?: string | null; timeZone: string };

export async function receivedDuesCents(where: Prisma.DuesPaymentWhereInput): Promise<number> {
  const { _sum } = await prisma.duesPayment.aggregate({ where: { ...where, voidedAt: null }, _sum: { amount: true, returnedAmount: true } });
  return toCents(_sum.amount) - toCents(_sum.returnedAmount);
}

export async function spentCents(where: Prisma.ExpenditureWhereInput): Promise<number> {
  return toCents((await prisma.expenditure.aggregate({ where: { ...where, voidedAt: null }, _sum: { amount: true } }))._sum.amount);
}

/** Hours that families bought out, and assessments they paid. */
export async function buyoutIncomeCents(organizationId: string, { from, to, timeZone }: DayRange): Promise<number> {
  const [purchases, charges] = await Promise.all([
    prisma.ptaVolunteerBuyoutPurchase.aggregate({
      where: { organizationId, status: { in: ["COMPLETED", "REFUNDED"] }, ...inMoments("completedAt", from, to, timeZone) },
      _sum: { totalCents: true, refundedAmountCents: true },
    }),
    prisma.ptaVolunteerAssessmentCharge.aggregate({
      where: { organizationId, status: { not: "VOID" }, ...inMoments("paidAt", from, to, timeZone) },
      _sum: { amountPaidCents: true, refundedCents: true },
    }),
  ]);
  return (purchases._sum.totalCents ?? 0) - (purchases._sum.refundedAmountCents ?? 0) + (charges._sum.amountPaidCents ?? 0) - (charges._sum.refundedCents ?? 0);
}

export async function getIncome(organizationId: string, range: DayRange): Promise<Income> {
  const [duesCents, gifts, buyoutCents] = await Promise.all([
    receivedDuesCents({ organizationId, ...inDays("paymentDate", range.from, range.to, range.timeZone) }),
    totalNetGifts({ organizationId, ...inDays("contributionDate", range.from, range.to, range.timeZone) }),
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
