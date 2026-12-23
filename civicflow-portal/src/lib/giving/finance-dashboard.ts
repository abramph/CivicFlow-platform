import { prisma } from "@/lib/prisma";
import { totalNetGifts, totalNetGiftsBy } from "./gift-totals";
import { ensureGivingRecordsAccessible } from "./module";
import { inDays, todayIn } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";

/**
 * CORE-GIVE-I (§37) — the organization finance dashboard. AGGREGATES ONLY:
 * everything here is org-level totals, after refunds; individual giving stays behind
 * contributions:individual:view on its own surfaces. Read-only.
 */

/** Normalize a schedule's amount to a monthly run rate (§37). */
export function monthlyRunRate(amount: number, frequency: string): number {
  switch (frequency) {
    case "WEEKLY":
      return (amount * 52) / 12;
    case "BIWEEKLY":
      return (amount * 26) / 12;
    case "MONTHLY":
      return amount;
    case "QUARTERLY":
      return amount / 3;
    case "ANNUALLY":
      return amount / 12;
    default:
      return 0;
  }
}

export interface FinanceDashboard {
  thisMonth: number;
  yearToDate: number;
  activeRecurringContributors: number;
  recurringMonthlyRunRate: number;
  pledgedTotal: number;
  receivedTowardPledges: number;
  failedNeedingAttention: number;
  topFunds: { name: string; total: number }[];
}

export async function getFinanceDashboard(organizationId: string): Promise<FinanceDashboard> {
  await ensureGivingRecordsAccessible(organizationId);

  const timeZone = await getOrganizationTimeZone(organizationId);
  const today = todayIn(timeZone);
  const sinceMonthStart = inDays("contributionDate", `${today.slice(0, 7)}-01`, null, timeZone);
  const sinceYearStart = inDays("contributionDate", `${today.slice(0, 4)}-01-01`, null, timeZone);
  const nonVoid = { organizationId, voidedAt: null } as const;

  const [thisMonth, yearToDate, activeSchedules, pledgeAgg, receivedTowardPledges, failedCount, netByFund] = await Promise.all([
    totalNetGifts({ ...nonVoid, ...sinceMonthStart }),
    totalNetGifts({ ...nonVoid, ...sinceYearStart }),
    prisma.recurringContributionSchedule.findMany({
      where: { organizationId, status: "ACTIVE" },
      select: { amount: true, frequency: true, contributorUserId: true },
    }),
    prisma.pledge.aggregate({
      where: { organizationId, status: { in: ["ACTIVE", "FULFILLED"] } },
      _sum: { pledgedAmount: true },
    }),
    totalNetGifts({ ...nonVoid, pledgeId: { not: null } }),
    prisma.recurringContributionSchedule.count({
      where: { organizationId, status: { in: ["PAYMENT_FAILED", "PAYMENT_ACTION_REQUIRED"] } },
    }),
    totalNetGiftsBy("fundId", { ...nonVoid, fundId: { not: null }, ...sinceYearStart }),
  ]);

  const topFunds = [...netByFund].filter(([, total]) => total.amount > 0).sort((a, b) => b[1].amount - a[1].amount).slice(0, 5);
  const fundIds = topFunds.map(([id]) => id);
  const funds = fundIds.length
    ? await prisma.fund.findMany({ where: { id: { in: fundIds }, organizationId }, select: { id: true, name: true } })
    : [];
  const fundName = new Map(funds.map((fund) => [fund.id, fund.name]));

  return {
    thisMonth,
    yearToDate,
    activeRecurringContributors: new Set(activeSchedules.map((schedule) => schedule.contributorUserId)).size,
    recurringMonthlyRunRate: activeSchedules.reduce(
      (sum, schedule) => sum + monthlyRunRate(Number(schedule.amount), schedule.frequency),
      0
    ),
    pledgedTotal: Number(pledgeAgg._sum.pledgedAmount ?? 0),
    receivedTowardPledges,
    failedNeedingAttention: failedCount,
    topFunds: topFunds.map(([id, total]) => ({ name: fundName.get(id) ?? "—", total: total.amount })),
  };
}
