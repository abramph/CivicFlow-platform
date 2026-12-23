import type { Prisma } from "@prisma/client";
import { calendarDay, inDays } from "@/lib/calendar-dates";
import { type DayRange, type Move, giftMoves, isInRange } from "@/lib/money-moves";
import { prisma } from "@/lib/prisma";
import { giftMoneySelect, goneCents, toCents } from "./net-gift";

/**
 * Totals of gifts. Without a range: what the gifts are worth now (net-gift.ts).
 * With one: what came in during it, less what went back during it, whenever
 * the gift was made (money-moves.ts). Never put contributionDate in `where`
 * for a period: that would take a refund off the month of the gift.
 *
 * Voided entries are always left out. The database adds up what was given;
 * only gifts that lost something are read.
 */

const notVoided = (where: Prisma.ContributionWhereInput): Prisma.ContributionWhereInput => ({ ...where, voidedAt: null });
const reduced = (where: Prisma.ContributionWhereInput): Prisma.ContributionWhereInput => ({
  AND: [notVoided(where), { OR: [{ refundedAmount: { gt: 0 } }, { providerDisputeStatus: "lost" }, { refundEvents: { some: { failedOn: { not: null } } } }] }],
});
const givenIn = (where: Prisma.ContributionWhereInput, range?: DayRange): Prisma.ContributionWhereInput =>
  range ? { AND: [notVoided(where), inDays("contributionDate", range.from, range.to, range.timeZone)] } : notVoided(where);

export const giftMovesSelect = {
  ...giftMoneySelect,
  contributionDate: true,
  refundedAt: true,
  disputeLostOn: true,
  refundEvents: { select: { amountCents: true, status: true, providerRefundId: true, refundedOn: true, failedOn: true, createdAt: true } },
} satisfies Prisma.ContributionSelect;

const lostCents = (gift: Parameters<typeof giftMoves>[0], range?: DayRange) =>
  range
    ? -giftMoves(gift, range.timeZone).filter((move) => isInRange(move.day, range)).reduce((sum, move) => sum + move.cents, 0)
    : goneCents(gift);

export async function totalNetGifts(where: Prisma.ContributionWhereInput, range?: DayRange): Promise<number> {
  const [given, gone] = await Promise.all([
    prisma.contribution.aggregate({ where: givenIn(where, range), _sum: { amount: true } }),
    prisma.contribution.findMany({ where: reduced(where), select: giftMovesSelect }),
  ]);
  return (toCents(given._sum.amount) - gone.reduce((sum, gift) => sum + lostCents(gift, range), 0)) / 100;
}

/** The same per campaign, event or fund. `count` is the number of gifts made, refunded ones included. */
export async function totalNetGiftsBy(
  field: "campaignId" | "eventId" | "fundId",
  where: Prisma.ContributionWhereInput,
  range?: DayRange
): Promise<Map<string, { amount: number; count: number }>> {
  const [groups, gifts] = await Promise.all([
    prisma.contribution.groupBy({ by: [field], where: givenIn(where, range), _sum: { amount: true }, _count: { id: true } }),
    prisma.contribution.findMany({ where: reduced(where), select: { ...giftMovesSelect, campaignId: true, eventId: true, fundId: true } }),
  ]);
  const totals = new Map(groups.map((group) => [group[field] ?? "", { cents: toCents(group._sum.amount), count: group._count.id }]));
  for (const gift of gifts) {
    const cents = lostCents(gift, range);
    if (cents === 0) continue;
    const total = totals.get(gift[field] ?? "") ?? { cents: 0, count: 0 };
    totals.set(gift[field] ?? "", { ...total, cents: total.cents - cents });
  }
  return new Map([...totals].map(([key, total]) => [key, { amount: total.cents / 100, count: total.count }]));
}

const lineSelect = {
  ...giftMovesSelect,
  id: true, memberId: true, campaignId: true, eventId: true, contributionNumber: true, contributorName: true, anonymityMode: true,
  paymentMethod: true, source: true, receiptRequested: true, refundReason: true,
  member: { select: { firstName: true, lastName: true, preferredName: true, email: true, phone: true } },
  campaign: { select: { name: true } },
  event: { select: { title: true } },
  fund: { select: { name: true } },
  contributionProgram: { select: { name: true } },
} satisfies Prisma.ContributionSelect;
export type GiftLine = { gift: Prisma.ContributionGetPayload<{ select: typeof lineSelect }>; day: string; cents: number; move: Move | null };

/**
 * A period entry by entry, newest first: each gift made in it (`move` is null)
 * and each return that happened in it. They add up to totalNetGifts.
 */
export async function giftLines(where: Prisma.ContributionWhereInput, range: DayRange): Promise<GiftLine[]> {
  const [made, lost] = await Promise.all([
    prisma.contribution.findMany({ where: givenIn(where, range), select: lineSelect }),
    prisma.contribution.findMany({ where: reduced(where), select: lineSelect }),
  ]);
  return [
    ...made.map((gift) => ({ gift, day: calendarDay(gift.contributionDate, range.timeZone), cents: toCents(gift.amount), move: null })),
    ...lost.flatMap((gift) => giftMoves(gift, range.timeZone).filter((move) => isInRange(move.day, range)).map((move) => ({ gift, day: move.day, cents: move.cents, move }))),
  ].sort((a, b) => b.day.localeCompare(a.day));
}

export const sumLines = (lines: { cents: number }[]) => lines.reduce((sum, line) => sum + line.cents, 0);
