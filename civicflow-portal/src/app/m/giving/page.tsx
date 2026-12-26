import Link from "next/link";
import { OpenInAppBanner } from "@/components/app/OpenInAppBanner";
import { getGatedMemberWebSession } from "@/lib/member-web-session";
import { getGivingSettings } from "@/lib/giving/module";
import { prisma } from "@/lib/prisma";
import { MemberGiveNow } from "@/components/giving/MemberGiveNow";
import { listMySchedules } from "@/lib/giving/recurring";
import { pendingCancellations } from "@/lib/giving/recurring-cancellation";
import { listMyPledges } from "@/lib/giving/pledges";
import { giftMoneySelect, refundShown, sumNetGifts } from "@/lib/giving/net-gift";
import { getMyHouseholdGiving } from "@/lib/giving/households";
import { calendarDay, todayIn } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { OrganizationTime } from "@/components/OrganizationTime";

const stopGiftsLink = (
  <Link href="/m/recurring-gifts" className="block text-sm font-semibold text-emerald-700 hover:underline">
    See or stop your recurring gifts
  </Link>
);

/**
 * CORE-GIVE-B — the member Give Now surface (docs/core-contributions-giving.md
 * §2). Voluntary giving only: nothing here ever shows a balance owed.
 */
export default async function MemberGivingPage({ searchParams }: { searchParams: Promise<{ org?: string }> }) {
  const { org } = await searchParams;
  const memberSession = await getGatedMemberWebSession(org);

  if (!memberSession) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-slate-100 p-6">
        <OpenInAppBanner deepLink="giving" title="Giving" />
        {stopGiftsLink}
      </div>
    );
  }

  const settings = await getGivingSettings(memberSession.organizationId);
  if (!settings.contributionsEnabled) {
    return (
      <main className="mx-auto max-w-2xl space-y-4 p-6">
        <h1 className="text-2xl font-bold text-slate-900">Giving</h1>
        <p className="rounded-xl border border-slate-200 bg-white px-4 py-6 text-center text-sm text-slate-600">
          {settings.givingAllowed
            ? `${memberSession.organizationName} has not enabled online giving yet.`
            : `${memberSession.organizationName} does not offer online giving.`}
        </p>
        {stopGiftsLink}
      </main>
    );
  }

  const [funds, myContributions, mySchedules, myPledges, myStatements] = await Promise.all([
    prisma.fund.findMany({
      where: { organizationId: memberSession.organizationId, status: "ACTIVE", allowOneTime: true },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: {
        id: true,
        name: true,
        description: true,
        suggestedAmounts: true,
        minimumAmount: true,
        maximumAmount: true,
        allowRecurring: true,
        allowPledges: true,
      },
    }),
    prisma.contribution.findMany({
      where: {
        organizationId: memberSession.organizationId,
        voidedAt: null,
        OR: [{ memberId: memberSession.memberId }, { contributorUserId: memberSession.userId }],
      },
      orderBy: { contributionDate: "desc" },
      select: {
        id: true,
        contributionNumber: true,
        ...giftMoneySelect,
        contributionDate: true,
        fund: { select: { name: true } },
        campaign: { select: { name: true } },
      },
      take: 25,
    }),
    listMySchedules(memberSession.organizationId, memberSession.userId),
    listMyPledges(memberSession.organizationId, memberSession.userId),
    prisma.contributionStatement.findMany({
      where: {
        organizationId: memberSession.organizationId,
        OR: [{ memberId: memberSession.memberId }, { contributorUserId: memberSession.userId }],
      },
      orderBy: [{ year: "desc" }, { version: "desc" }],
      select: { id: true, year: true, version: true, status: true, totalAmount: true },
    }),
  ]);

  const timeZone = await getOrganizationTimeZone(memberSession.organizationId);
  const pendingCancels = await pendingCancellations(mySchedules);
  const householdGiving = memberSession.memberId
    ? await getMyHouseholdGiving(memberSession.organizationId, memberSession.memberId)
    : ({ visibility: "NONE" } as const);
  let householdStatements: { id: string; year: number; version: number; status: string; total: number }[] = [];
  if (householdGiving.visibility !== "NONE" && memberSession.memberId) {
    const me = await prisma.orgMember.findUnique({
      where: { id: memberSession.memberId },
      select: { householdId: true },
    });
    if (me?.householdId) {
      const rows = await prisma.contributionStatement.findMany({
        where: { organizationId: memberSession.organizationId, householdId: me.householdId },
        orderBy: [{ year: "desc" }, { version: "desc" }],
        select: { id: true, year: true, version: true, status: true, totalAmount: true },
      });
      householdStatements = rows.map((row) => ({
        id: row.id,
        year: row.year,
        version: row.version,
        status: row.status,
        total: Number(row.totalAmount),
      }));
    }
  }
  const householdGivingView =
    householdGiving.visibility === "NONE"
      ? null
      : {
          visibility: householdGiving.visibility,
          householdName: householdGiving.householdName,
          year: householdGiving.year,
          memberSubtotals: householdGiving.memberSubtotals,
          householdTotal: householdGiving.householdTotal,
          contributions:
            householdGiving.visibility === "SHARED"
              ? householdGiving.contributions.map((row) => ({
                  date: row.date.toISOString(),
                  memberName: row.memberName,
                  designation: row.designation,
                  amount: row.amount,
                  refundedAmount: row.refundedAmount,
                  providerDisputeStatus: row.providerDisputeStatus,
                }))
              : null,
        };

  const yearTotal = sumNetGifts(
    myContributions.filter((row) => calendarDay(row.contributionDate, timeZone).slice(0, 4) === todayIn(timeZone).slice(0, 4))
  );

  return (
    <main className="mx-auto max-w-2xl space-y-6 p-6">
      <h1 className="text-2xl font-bold text-slate-900">{settings.terminology}</h1>
      <p className="text-sm text-slate-600">
        Every gift here is voluntary — you choose what to give, and changing your mind never creates a balance owed.
      </p>
      <OrganizationTime timeZone={timeZone}>
      <MemberGiveNow
        organizationId={memberSession.organizationId}
        terminology={settings.terminology}
        funds={funds.map((fund) => ({
          id: fund.id,
          name: fund.name,
          description: fund.description,
          suggestedAmounts: fund.suggestedAmounts.map((amount) => Number(amount)),
          minimumAmount: fund.minimumAmount != null ? Number(fund.minimumAmount) : null,
          maximumAmount: fund.maximumAmount != null ? Number(fund.maximumAmount) : null,
          allowRecurring: fund.allowRecurring,
          allowPledges: fund.allowPledges,
        }))}
        pledges={myPledges.map((pledge) => ({
          id: pledge.id,
          fundId: pledge.fundId,
          fundName: pledge.fundName,
          campaignName: pledge.campaignName,
          pledged: pledge.pledged,
          contributed: pledge.contributed,
          remainingTowardPledge: pledge.remainingTowardPledge,
          progressPercent: pledge.progressPercent,
          status: pledge.status,
        }))}
        schedules={mySchedules.map((schedule) => ({
          id: schedule.id,
          fundName: schedule.fund.name,
          amount: Number(schedule.amount),
          frequency: schedule.frequency,
          status: schedule.status,
          nextContributionDate: schedule.nextContributionDate?.toISOString() ?? null,
          paymentMethodDescriptor: schedule.paymentMethodDescriptor,
          coverProcessingCosts: schedule.coverProcessingCosts,
          cancellationRequestedAt: pendingCancels.get(schedule.id)?.toISOString() ?? null,
        }))}
        coverage={{
          offered: settings.processingCostCoverageMode === "OPTIONAL_CONTRIBUTOR_COVERAGE",
          percentBps: settings.processingCostCoveragePercentBps,
          fixedCents: settings.processingCostCoverageFixedCents,
        }}
        statements={myStatements.map((statement) => ({
          id: statement.id,
          year: statement.year,
          version: statement.version,
          status: statement.status,
          total: Number(statement.totalAmount),
        }))}
        householdGiving={householdGivingView}
        householdStatements={householdStatements}
        yearTotal={yearTotal}
        history={myContributions.map((row) => ({
          id: row.id,
          contributionNumber: row.contributionNumber,
          amount: Number(row.amount),
          refundedAmount: refundShown(row),
          providerDisputeStatus: row.providerDisputeStatus,
          date: row.contributionDate.toISOString(),
          designation: row.fund?.name ?? row.campaign?.name ?? "General",
        }))}
      />
      </OrganizationTime>
    </main>
  );
}
