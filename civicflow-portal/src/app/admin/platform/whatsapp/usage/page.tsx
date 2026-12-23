import { requireSuperAdmin } from "@/lib/auth-guards";
import { PageHeader, SectionCard } from "@/components/app/PageChrome";
import { prisma } from "@/lib/prisma";
import {
  CostByMonthChart,
  DeliveredVsFailedChart,
  MessagesPerDayChart,
  TopOrgsByUsageChart,
} from "@/components/admin/SmsUsageCharts";
import { PLATFORM_TIME_ZONE, addDays, calendarDay, formatDate, momentFromWallClock, todayIn } from "@/lib/calendar-dates";

export default async function WhatsAppUsagePage() {
  await requireSuperAdmin();

  const today = todayIn(PLATFORM_TIME_ZONE);
  const thirtyDaysAgo = momentFromWallClock(addDays(today, -30), PLATFORM_TIME_ZONE);
  const fourteenDaysAgo = momentFromWallClock(addDays(today, -14), PLATFORM_TIME_ZONE);
  const monthStart = momentFromWallClock(`${today.slice(0, 7)}-01`, PLATFORM_TIME_ZONE);
  const sixMonthsAgo = new Date(monthStart);
  sixMonthsAgo.setUTCMonth(sixMonthsAgo.getUTCMonth() - 6);

  const [perDayRows, statusRows, costRows, topOrgGroups] = await Promise.all([
    prisma.$queryRaw<{ day: Date; count: bigint }[]>`
      SELECT DATE_TRUNC('day', "createdAt")::date AS day, COUNT(*)::int AS count
      FROM "WhatsAppMessage"
      WHERE "createdAt" >= ${thirtyDaysAgo}
      GROUP BY day ORDER BY day ASC
    `,
    // WhatsAppMessage.status holds only the latest known status per message
    // (not a history) -- a message that reached READ was DELIVERED at some
    // point but won't show DELIVERED as its current status, so both count
    // as "delivered" here. Same reasoning folds UNDELIVERED into "failed"
    // alongside FAILED.
    prisma.$queryRaw<{ day: Date; status: string; count: bigint }[]>`
      SELECT DATE_TRUNC('day', "createdAt")::date AS day, status, COUNT(*)::int AS count
      FROM "WhatsAppMessage"
      WHERE "createdAt" >= ${fourteenDaysAgo} AND status IN ('DELIVERED', 'READ', 'FAILED', 'UNDELIVERED')
      GROUP BY day, status ORDER BY day ASC
    `,
    prisma.$queryRaw<{ month: Date; cost: bigint }[]>`
      SELECT DATE_TRUNC('month', "createdAt")::date AS month, SUM(COALESCE("actualCostCents", "costEstimateCents", 0))::int AS cost
      FROM "WhatsAppMessage"
      WHERE "createdAt" >= ${sixMonthsAgo}
      GROUP BY month ORDER BY month ASC
    `,
    prisma.whatsAppMessage.groupBy({
      by: ["organizationId"],
      where: { createdAt: { gte: monthStart } },
      _count: { _all: true },
      orderBy: { _count: { organizationId: "desc" } },
      take: 8,
    }),
  ]);

  const orgNames = await prisma.organization.findMany({
    where: { id: { in: topOrgGroups.map((g) => g.organizationId) } },
    select: { id: true, name: true },
  });
  const orgNameById = new Map(orgNames.map((o) => [o.id, o.name]));

  const messagesPerDay = perDayRows.map((row) => ({ day: calendarDay(row.day, PLATFORM_TIME_ZONE), count: Number(row.count) }));

  const deliveredVsFailedByDay = new Map<string, { delivered: number; failed: number }>();
  for (const row of statusRows) {
    const key = calendarDay(row.day, PLATFORM_TIME_ZONE);
    const entry = deliveredVsFailedByDay.get(key) ?? { delivered: 0, failed: 0 };
    if (row.status === "DELIVERED" || row.status === "READ") entry.delivered += Number(row.count);
    if (row.status === "FAILED" || row.status === "UNDELIVERED") entry.failed += Number(row.count);
    deliveredVsFailedByDay.set(key, entry);
  }
  const deliveredVsFailed = Array.from(deliveredVsFailedByDay.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, counts]) => ({ day, ...counts }));

  const costByMonth = costRows.map((row) => ({
    month: formatDate(row.month, PLATFORM_TIME_ZONE, undefined, { month: "short", year: "2-digit" }),
    costCents: Number(row.cost),
  }));

  const topOrgs = topOrgGroups.map((group) => ({
    name: orgNameById.get(group.organizationId) ?? "Unknown organization",
    count: group._count._all,
  }));

  return (
    <main className="space-y-6">
      <PageHeader
        title="WhatsApp Usage Dashboard"
        description="Volume, delivery, cost, and top-organization trends across the platform."
        actions={[{ href: "/admin/platform/whatsapp", label: "Back to WhatsApp Administration" }]}
      />

      <SectionCard title="Messages Per Day" description="Last 30 days.">
        <MessagesPerDayChart data={messagesPerDay} />
      </SectionCard>

      <SectionCard title="Delivery Rate" description="Delivered/read vs. failed/undelivered messages per day, last 14 days.">
        <DeliveredVsFailedChart data={deliveredVsFailed} />
      </SectionCard>

      <SectionCard title="Cost by Month" description="Twilio cost (actual where known, else estimated), last 6 months.">
        <CostByMonthChart data={costByMonth} />
      </SectionCard>

      <SectionCard title="Top Organizations by Usage" description="Message volume this month, top 8 organizations.">
        <TopOrgsByUsageChart data={topOrgs} />
      </SectionCard>
    </main>
  );
}
