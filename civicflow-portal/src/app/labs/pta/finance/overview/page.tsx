import { getPtaPageGate } from "@/lib/labs/pta/guard";
import { currentFiscalYear } from "@/lib/income";
import { getFinanceSummary } from "@/lib/reimbursements";
import { prisma } from "@/lib/prisma";
import { SectionCard } from "@/components/app/PageChrome";
import { PtaFinanceOverview } from "@/components/labs/pta/PtaFinanceOverview";
import { formatDate } from "@/lib/formatting";
import { getOrganizationTimeZone } from "@/lib/organization-time";

export default async function TreasurerOverviewPage() {
  const { organizationId, access } = await getPtaPageGate("budget:read");
  if (!access.available) return null;

  const settings = await prisma.orgSettings.findUnique({ where: { organizationId }, select: { fiscalYearStart: true } });
  // The fiscal year running now, not the one a school-year label names: with
  // a year that starts in January, "2025-2026" would leave out all of 2026.
  const timeZone = await getOrganizationTimeZone(organizationId);
  const window = currentFiscalYear(settings?.fiscalYearStart ?? 1, timeZone);
  const summary = await getFinanceSummary(organizationId, window);

  return (
    <SectionCard title="Finance overview" description={`${formatDate(window.firstDay, timeZone)} to ${formatDate(window.lastDay, timeZone)}. Money received, less refunds and reversals; voided entries are left out.`}>
      <PtaFinanceOverview summary={summary} />
    </SectionCard>
  );
}
