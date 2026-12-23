import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { giftMoneySelect, goneCents, toCents } from "./net-gift";

/**
 * Totals by the rule in net-gift.ts. Voided entries are always left out. The
 * database adds up what was given; only refunded and lost gifts are read.
 */

const notVoided = (where: Prisma.ContributionWhereInput): Prisma.ContributionWhereInput => ({ ...where, voidedAt: null });
const reduced = (where: Prisma.ContributionWhereInput): Prisma.ContributionWhereInput => ({
  AND: [notVoided(where), { OR: [{ refundedAmount: { gt: 0 } }, { providerDisputeStatus: "lost" }] }],
});

export async function totalNetGifts(where: Prisma.ContributionWhereInput): Promise<number> {
  const [given, gone] = await Promise.all([
    prisma.contribution.aggregate({ where: notVoided(where), _sum: { amount: true } }),
    prisma.contribution.findMany({ where: reduced(where), select: giftMoneySelect }),
  ]);
  return (toCents(given._sum.amount) - gone.reduce((sum, gift) => sum + goneCents(gift), 0)) / 100;
}

/** The same per campaign, event or fund. `count` includes refunded gifts. */
export async function totalNetGiftsBy(
  field: "campaignId" | "eventId" | "fundId",
  where: Prisma.ContributionWhereInput
): Promise<Map<string, { amount: number; count: number }>> {
  const [groups, gifts] = await Promise.all([
    prisma.contribution.groupBy({ by: [field], where: notVoided(where), _sum: { amount: true }, _count: { id: true } }),
    prisma.contribution.findMany({ where: reduced(where), select: { ...giftMoneySelect, campaignId: true, eventId: true, fundId: true } }),
  ]);
  const gone = new Map<string | null, number>();
  for (const gift of gifts) gone.set(gift[field], (gone.get(gift[field]) ?? 0) + goneCents(gift));
  return new Map(
    groups.map((group) => [
      group[field] ?? "",
      { amount: (toCents(group._sum.amount) - (gone.get(group[field]) ?? 0)) / 100, count: group._count.id },
    ])
  );
}
