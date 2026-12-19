import Link from "next/link";
import { notFound } from "next/navigation";
import { SectionCard } from "@/components/app/PageChrome";
import { PtaVolunteerHouseholdPicker } from "@/components/labs/pta/PtaVolunteerHouseholdPicker";
import { PtaVolunteerOfflinePaymentForm } from "@/components/labs/pta/PtaVolunteerOfflinePaymentForm";
import { PtaVolunteerPaymentsManager } from "@/components/labs/pta/PtaVolunteerPaymentsManager";
import { getPtaPageGate } from "@/lib/labs/pta/guard";
import { checkVolunteerHoursAvailable, checkVolunteerPaymentsVisible } from "@/lib/labs/pta/volunteer-hours/guard";
import { listVolunteerPayments } from "@/lib/labs/pta/volunteer-hours/payment-recovery";
import { listVolunteerRequirementPeriods } from "@/lib/labs/pta/volunteer-hours/periods";

/** Volunteer-hour payments for the people who handle the money. Stays open
 * when buyouts are switched off: payments already taken still need settling. */
export default async function PtaVolunteerPaymentsPage({ searchParams }: { searchParams: Promise<{ period?: string }> }) {
  const { organizationId, session, can } = await getPtaPageGate("pta:volunteer-payments:record-offline");
  if (!(await checkVolunteerPaymentsVisible(organizationId))) return <p className="text-sm text-slate-700">Not available for this organization.</p>;

  const periods = await listVolunteerRequirementPeriods(organizationId);
  if (periods.length === 0) return <p className="text-sm text-slate-700">There is no volunteer requirement period yet.</p>;
  const { period: chosen } = await searchParams;
  const period = chosen ? periods.find((p) => p.id === chosen) : (periods.find((p) => p.status === "ACTIVE") ?? periods[0]);
  if (!period) notFound();

  const [payments, buyoutAvailable] = await Promise.all([
    listVolunteerPayments(organizationId, period.id, undefined, session.userId),
    checkVolunteerHoursAvailable(organizationId, "buyout"),
  ]);

  return (
    <>
      <nav aria-label="Requirement period" className="flex flex-wrap gap-3 text-sm">
        {periods.map((p) => (
          <Link
            key={p.id}
            href={`/labs/pta/finance/volunteer-payments?period=${p.id}`}
            aria-current={p.id === period.id ? "page" : undefined}
            className={p.id === period.id ? "font-semibold text-slate-950" : "text-emerald-800 underline"}
          >
            {p.name}
          </Link>
        ))}
      </nav>
      <SectionCard title="Volunteer payments" description="Payment history, refunds, and payments that need an officer's answer.">
        <PtaVolunteerPaymentsManager key={period.id} periodId={period.id} payments={payments} canRefund={can("pta:volunteer-payments:refund")} />
      </SectionCard>
      {buyoutAvailable ? null : (
        <SectionCard title="Look up a family" description="Hours, the buyout amount, payments and what you can do for one family.">
          <PtaVolunteerHouseholdPicker periodId={period.id} />
        </SectionCard>
      )}
      {buyoutAvailable ? (
        <SectionCard
          title="Record an offline buyout payment or look up a family"
          description="Cash, check, Zelle, Cash App, or other approved offline payment. Purchased hours are credited immediately — this is the verification step."
        >
          <PtaVolunteerOfflinePaymentForm periodId={period.id} />
        </SectionCard>
      ) : null}
    </>
  );
}
