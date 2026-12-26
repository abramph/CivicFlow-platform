import { Prisma } from "@prisma/client";
import { addDays, calendarDay, momentDay } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { prisma } from "@/lib/prisma";

type DuesPlan = {
  accountId: string;
  amount: number;
  frequency: string;
};

/**
 * Dues periods are days on the organization's calendar ("2026-12-01"), never
 * moments, so the same periods come out whatever clock the server runs on.
 */
type Period = { duesAccountId: string; periodStart: Date; periodEnd: Date; amountDue: number; dueDate: Date };

const parts = (day: string) => day.split("-").map(Number) as [number, number, number];
const toDay = (year: number, month: number, date: number) => new Date(Date.UTC(year, month - 1, date)).toISOString().slice(0, 10);
const firstOfMonth = (day: string) => `${day.slice(0, 7)}-01`;

/** 31 January plus a month is 3 March, as it always was: periods already charged keep their days. */
function addMonths(day: string, months: number): string {
  const [year, month, date] = parts(day);
  return toDay(year, month + months, date);
}

function addFrequency(day: string, frequency: string): string {
  const normalized = frequency.toLowerCase();
  if (normalized.includes("year") || normalized.includes("annual")) return addMonths(day, 12);
  if (normalized.includes("quarter")) return addMonths(day, 3);
  if (normalized.includes("week")) return addDays(day, 7);
  return addMonths(day, 1);
}

// The stamps that generated periods have always had. See calendar-dates.ts, rule 1.
const startStamp = (day: string) => new Date(`${day}T00:00:00.000Z`);
const endStamp = (day: string) => new Date(`${day}T23:59:59.999Z`);

async function getSettings(organizationId: string) {
  return prisma.orgSettings.upsert({
    where: { organizationId },
    update: {},
    create: { organizationId },
  });
}

async function resolveDuesPlan(memberId: string): Promise<DuesPlan | null> {
  const member = await prisma.orgMember.findFirst({
    where: { id: memberId },
    include: {
      membershipCategory: {
        include: { standardDuesCategory: true },
      },
      duesAccounts: {
        where: { isActive: true },
        orderBy: [{ memberId: "desc" }, { createdAt: "asc" }],
        take: 1,
      },
    },
  });

  if (!member) return null;

  const memberAccount = member.duesAccounts[0];
  if (memberAccount) {
    return {
      accountId: memberAccount.id,
      amount: Number(memberAccount.amountDefault ?? 0),
      frequency: memberAccount.frequency,
    };
  }

  const duesCategory = member.membershipCategory?.standardDuesCategory;
  if (!duesCategory) return null;

  const sharedAccount = await prisma.duesAccount.findFirst({
    where: {
      organizationId: member.organizationId,
      categoryId: duesCategory.id,
      memberId: null,
      isActive: true,
    },
    orderBy: { createdAt: "asc" },
  });

  if (sharedAccount) {
    return {
      accountId: sharedAccount.id,
      amount: Number(sharedAccount.amountDefault ?? duesCategory.amountDefault ?? 0),
      frequency: sharedAccount.frequency || duesCategory.frequency || "monthly",
    };
  }

  const createdAccount = await prisma.duesAccount.create({
    data: {
      organizationId: member.organizationId,
      name: `${duesCategory.name} Dues`,
      categoryId: duesCategory.id,
      amountDefault: duesCategory.amountDefault ?? new Prisma.Decimal(0),
      frequency: duesCategory.frequency || "monthly",
      isActive: true,
      notes: "Generated from membership category dues plan.",
    },
  });

  return {
    accountId: createdAccount.id,
    amount: Number(createdAccount.amountDefault ?? 0),
    frequency: createdAccount.frequency,
  };
}

async function getAccrualStart(member: { organizationId: string; joinDate: Date | null; createdAt: Date }, timeZone: string, requestedStart: string | null): Promise<string> {
  const settings = await getSettings(member.organizationId);
  const joinDay = member.joinDate ? calendarDay(member.joinDate, timeZone) : momentDay(member.createdAt, timeZone);
  let policyStart = joinDay;
  if (settings.duesStartRule === "FIRST_OF_NEXT_MONTH") policyStart = addMonths(firstOfMonth(joinDay), 1);
  if (settings.duesStartRule === "MANUAL" && requestedStart) policyStart = requestedStart;
  const start = requestedStart && requestedStart > policyStart ? requestedStart : policyStart;

  // Hard floor, independent of duesStartRule and whether a start date was
  // supplied — prevents retroactively billing members for periods before
  // this org's dues history is actually known (e.g. a desktop→cloud
  // migration that didn't import a per-member charge ledger).
  const floor = settings.duesAccrualNotBeforeDate ? calendarDay(settings.duesAccrualNotBeforeDate, timeZone) : null;
  return floor && start < floor ? floor : start;
}

async function buildExpectedPeriods(memberId: string, startDate: Date | undefined, endDate: Date): Promise<{ periods: Period[]; timeZone: string }> {
  const member = await prisma.orgMember.findFirst({ where: { id: memberId } });
  if (!member) throw new Error("Member not found");
  const timeZone = await getOrganizationTimeZone(member.organizationId);
  const plan = await resolveDuesPlan(memberId);
  if (!plan) return { periods: [], timeZone };

  const periods: Period[] = [];
  const last = calendarDay(endDate, timeZone);
  let day = await getAccrualStart(member, timeZone, startDate ? calendarDay(startDate, timeZone) : null);
  while (day <= last) {
    const next = addFrequency(day, plan.frequency);
    const end = endStamp(addDays(next, -1));
    periods.push({ duesAccountId: plan.accountId, periodStart: startStamp(day), periodEnd: end, amountDue: plan.amount, dueDate: end });
    day = next;
  }
  return { periods, timeZone };
}

export async function calculateExpectedDuesForMember(memberId: string, startDate: Date, endDate: Date) {
  const { periods } = await buildExpectedPeriods(memberId, startDate, endDate);
  return {
    periods,
    expectedAmount: periods.reduce((sum, period) => sum + period.amountDue, 0),
  };
}

export async function generateMissingDuesChargesForMember(memberId: string, asOfDate = new Date(), startDate?: Date) {
  const member = await prisma.orgMember.findFirst({ where: { id: memberId } });
  if (!member) throw new Error("Member not found");

  const { periods, timeZone } = await buildExpectedPeriods(memberId, startDate, asOfDate);
  const generated = [];
  const skipped = [];
  // Compared by day: a period charged earlier from a server on another clock
  // has other stamps and is still the same period.
  const periodKey = (row: { duesAccountId: string; periodStart: Date | null; periodEnd: Date | null }) =>
    `${row.duesAccountId}:${calendarDay(row.periodStart, timeZone)}:${calendarDay(row.periodEnd, timeZone)}`;
  const charged = new Map(
    (await prisma.duesCharge.findMany({
      where: { organizationId: member.organizationId, memberId },
      select: { id: true, duesAccountId: true, periodStart: true, periodEnd: true },
    })).map((row) => [periodKey(row), row.id])
  );

  for (const period of periods) {
    if (period.amountDue <= 0) {
      skipped.push({ ...period, reason: "zero_amount" });
      continue;
    }
    const existingId = charged.get(periodKey(period));
    if (existingId) {
      skipped.push({ ...period, reason: "existing", existingId });
      continue;
    }

    generated.push(
      await prisma.duesCharge.create({
        data: {
          organizationId: member.organizationId,
          memberId,
          duesAccountId: period.duesAccountId,
          amountDue: period.amountDue,
          dueDate: period.dueDate,
          periodStart: period.periodStart,
          periodEnd: period.periodEnd,
          status: "PENDING",
          notes: "Generated from dues accrual.",
        },
      })
    );
  }

  return { generated, skipped, periods };
}

export async function generateMissingDuesChargesForOrganization(organizationId: string, asOfDate = new Date(), startDate?: Date) {
  const members = await prisma.orgMember.findMany({
    where: { organizationId, membershipStatus: { in: ["active", "pending"] } },
    select: { id: true },
  });

  let generatedCount = 0;
  let skippedCount = 0;
  for (const member of members) {
    const result = await generateMissingDuesChargesForMember(member.id, asOfDate, startDate);
    generatedCount += result.generated.length;
    skippedCount += result.skipped.length;
  }

  return { memberCount: members.length, generatedCount, skippedCount };
}
