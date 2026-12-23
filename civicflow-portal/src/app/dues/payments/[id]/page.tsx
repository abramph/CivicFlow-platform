import Link from "next/link";
import { requirePermission } from "@/lib/auth-guards";
import { paymentMethodLabels } from "@/lib/payment-methods";
import { prisma } from "@/lib/prisma";
import { PageHeader, SectionCard, StatCard } from "@/components/app/PageChrome";
import { duesPaymentStateText } from "@/components/app/DuesPaymentHistory";
import { CorrectDuesPaymentForm } from "@/components/forms/CorrectDuesPaymentForm";
import { DuesReceiptButton } from "@/components/forms/DuesReceiptButton";
import { calendarDay, todayIn } from "@/lib/calendar-dates";
import { correctionRefusal, isCardDuesPayment } from "@/lib/dues-corrections";
import { CORRECTION_LABEL, keptCents, owedCents, toCents, unappliedCents } from "@/lib/dues-money";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { formatCurrency, formatDate, formatDateTime, formatEnumLabel, formatPersonName, formatText } from "@/lib/formatting";

export default async function DuesPaymentDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { session, organizationId, role, can } = await requirePermission("dues:read");
  const { id } = await params;

  const [payment, methodConfigs, timeZone] = await Promise.all([
    prisma.duesPayment.findFirst({
      where: { id, organizationId },
      include: {
        member: true,
        duesAccount: true,
        duesCharge: { include: { duesAccount: true, adjustments: { select: { amount: true } } } },
        allocations: { include: { duesCharge: { select: { id: true, dueDate: true, duesAccount: { select: { name: true } } } } }, orderBy: { createdAt: "asc" } },
        corrections: { orderBy: { createdAt: "asc" } },
        replacementFor: { select: { duesPaymentId: true } },
        receipt: true,
      },
    }),
    prisma.paymentMethodConfig.findMany({ where: { organizationId }, orderBy: [{ sortOrder: "asc" }, { label: "asc" }], select: { method: true, label: true, isActive: true } }),
    getOrganizationTimeZone(organizationId),
  ]);

  if (!payment) {
    return (
      <main className="space-y-6">
        <PageHeader
          title="Dues payment not found"
          description="The requested dues payment does not exist in your organization."
          actions={[
            { href: "/dues/payments", label: "Back to Dues Payments" },
            { href: "/dashboard", label: "Back to Dashboard" },
          ]}
        />
      </main>
    );
  }

  const canWrite = can("dues:write");
  const methodLabel = (method: string) => methodConfigs.find((row) => row.method === method)?.label ?? paymentMethodLabels.get(method as typeof payment.method) ?? formatEnumLabel(method);
  const kept = keptCents(payment);
  const returned = toCents(payment.returnedAmount);
  const refusal = canWrite && kept > 0 ? await correctionRefusal(organizationId, payment.memberId, { userId: session.userId, role }) : null;
  // What the payment covers now, per charge.
  const covers = new Map<string, { label: string; cents: number }>();
  for (const row of payment.allocations) {
    const label = `${row.duesCharge.duesAccount.name}, due ${formatDate(row.duesCharge.dueDate, timeZone)}`;
    covers.set(row.duesChargeId, { label, cents: (covers.get(row.duesChargeId)?.cents ?? 0) + toCents(row.amount) });
  }
  if (!payment.allocationsRecorded && payment.duesCharge) {
    covers.set(payment.duesCharge.id, { label: `${payment.duesCharge.duesAccount.name}, due ${formatDate(payment.duesCharge.dueDate, timeZone)}`, cents: kept });
  }
  const covered = [...covers].filter(([, row]) => row.cents !== 0);
  const credit = unappliedCents(payment);
  // Only methods that exist in the settings can be chosen for the corrected entry, and the one it already has.
  const methods = methodConfigs.filter((row) => row.isActive || row.method === payment.method).map(({ method, label }) => ({ method: method as string, label }));

  return (
    <main className="space-y-6">
      <PageHeader
        title="Dues Payment Detail"
        description="What was paid, what it covers, and every correction made to it."
        actions={[
          { href: `/members/${payment.member.id}`, label: "View Member" },
          { href: "/dues/payments", label: "Back to Dues Payments" },
          { href: "/dashboard", label: "Back to Dashboard" },
        ]}
      />

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Member" value={formatPersonName(payment.member)} />
        <StatCard label="Payment Date" value={formatDate(payment.paymentDate, timeZone)} />
        <StatCard label="Method" value={methodLabel(payment.method)} />
        <StatCard label="Amount" value={formatCurrency(payment.amount)} />
        <StatCard label="Status" value={duesPaymentStateText(payment)} />
        {returned > 0 ? <StatCard label="Refunded or reversed" value={formatCurrency(returned / 100)} /> : null}
        {returned > 0 ? <StatCard label="Left of this payment" value={formatCurrency(kept / 100)} /> : null}
      </div>

      <SectionCard title="Payment Overview" description="A payment covers the charge it was entered for first, then the person's other open charges.">
        <div className="grid gap-4 md:grid-cols-2">
          <StatCard label="Reference" value={formatText(payment.reference, "No reference provided")} />
          <StatCard label="Dues Account" value={payment.duesAccount?.name ?? payment.duesCharge?.duesAccount.name ?? "No linked account"} />
          {payment.duesCharge ? (
            <>
              <StatCard label="Charge Status" value={formatEnumLabel(payment.duesCharge.status)} />
              <StatCard label="Charge Balance" value={formatCurrency(owedCents(payment.duesCharge) / 100)} />
            </>
          ) : null}
        </div>
        <ul className="mt-4 space-y-1 text-sm text-slate-900">
          {covered.map(([chargeId, row]) => (
            <li key={chargeId}>
              {formatCurrency(row.cents / 100)} covers <Link href={`/dues/charges/${chargeId}`} className="text-emerald-700 hover:underline">{row.label}</Link>
            </li>
          ))}
          {credit > 0 ? <li>{formatCurrency(credit / 100)} covers no charge yet and is credit on the account.</li> : null}
        </ul>
        {payment.replacementFor ? (
          <p className="mt-4 text-sm text-slate-700">
            This payment replaces <Link href={`/dues/payments/${payment.replacementFor.duesPaymentId}`} className="text-emerald-700 hover:underline">an earlier entry that was reversed</Link>.
          </p>
        ) : null}
        {payment.notes ? (
          <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-4">
            <p className="text-sm font-medium text-slate-950">Notes</p>
            <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-800">{payment.notes}</p>
          </div>
        ) : null}
      </SectionCard>

      <SectionCard title="Receipt" description={payment.receipt ? `Receipt ${payment.receipt.receiptNumber}. ${payment.receipt.deliveredAt ? `Sent ${formatDateTime(payment.receipt.deliveredAt, timeZone)}.` : (payment.receipt.errorMessage ?? "Not sent by e-mail.")}` : "No receipt has been made for this payment."}>
        {payment.receipt || kept > 0 ? <DuesReceiptButton paymentId={payment.id} receipt={payment.receipt ? { receiptNumber: payment.receipt.receiptNumber } : null} canWrite={canWrite} /> : null}
      </SectionCard>

      <SectionCard title="Corrections" description="Reversals and refunds of this payment. They are kept for good.">
        {payment.corrections.length === 0 ? <p className="mb-4 text-sm text-slate-600">This payment has no corrections.</p> : (
          <div className="mb-4 overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead className="bg-slate-50 text-left text-slate-700">
                <tr>
                  <th className="px-4 py-3">Date</th>
                  <th className="px-4 py-3">What</th>
                  <th className="px-4 py-3">Amount</th>
                  <th className="px-4 py-3">Reason</th>
                  <th className="px-4 py-3">Recorded by</th>
                </tr>
              </thead>
              <tbody>
                {payment.corrections.map((row) => (
                  <tr key={row.id} className="border-t border-slate-100 text-slate-900">
                    <td className="px-4 py-3">{formatDate(row.effectiveDate, timeZone)}</td>
                    <td className="px-4 py-3">
                      {CORRECTION_LABEL[row.kind]}{row.method ? `, ${methodLabel(row.method)}` : ""}{row.reference ? ` (${row.reference})` : ""}
                      {row.withdrawnAt ? <p className="text-xs text-amber-800">No longer counts: {row.withdrawnReason}</p> : null}
                      {row.replacementPaymentId ? <p className="text-xs"><Link href={`/dues/payments/${row.replacementPaymentId}`} className="text-emerald-700 hover:underline">Replaced by this payment</Link></p> : null}
                    </td>
                    <td className="px-4 py-3">{formatCurrency(row.amount)}</td>
                    <td className="px-4 py-3">{row.reason}</td>
                    <td className="px-4 py-3">{row.createdByEmail ?? (row.providerObjectId ? "Stripe" : "—")}<p className="text-xs text-slate-600">{formatDateTime(row.createdAt, timeZone)}</p></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!canWrite || kept === 0 ? null : refusal ? <p className="text-sm text-slate-700">{refusal}</p> : (
          <CorrectDuesPaymentForm
            paymentId={payment.id}
            keptCents={kept}
            returnedCents={returned}
            isCardPayment={isCardDuesPayment(payment)}
            today={todayIn(timeZone)}
            original={{ paymentDate: calendarDay(payment.paymentDate, timeZone), method: payment.method, reference: payment.reference }}
            methods={methods}
          />
        )}
      </SectionCard>
    </main>
  );
}
