import { notFound } from "next/navigation";
import { requirePermission } from "@/lib/auth-guards";
import { PrintButton } from "@/components/app/PrintButton";
import { CORRECTION_LABEL, keptCents } from "@/lib/dues-money";
import { formatCurrency, formatDate, formatEnumLabel, formatPersonName } from "@/lib/formatting";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { paymentMethodLabels } from "@/lib/payment-methods";
import { prisma } from "@/lib/prisma";

/** A dues receipt to print. Refunds and reversals are read now, so an old receipt shows them too. */
export default async function DuesReceiptPage({ params }: { params: Promise<{ id: string }> }) {
  const { organizationId } = await requirePermission("dues:read");
  const { id } = await params;
  const [payment, method, timeZone] = await Promise.all([
    prisma.duesPayment.findFirst({
      where: { id, organizationId },
      include: {
        receipt: true,
        corrections: { where: { withdrawnAt: null }, orderBy: { createdAt: "asc" } },
        duesAccount: { select: { name: true } },
        member: { select: { firstName: true, lastName: true, preferredName: true, ptaHouseholdBilling: { select: { displayName: true } } } },
        organization: { select: { name: true, email: true, phone: true } },
      },
    }),
    prisma.paymentMethodConfig.findMany({ where: { organizationId }, select: { method: true, label: true } }),
    getOrganizationTimeZone(organizationId),
  ]);
  if (!payment?.receipt) notFound();
  const row = "flex justify-between gap-6 border-b border-slate-200 py-2 text-sm text-slate-900";
  return (
    <main className="mx-auto max-w-xl space-y-6 rounded-xl border border-slate-300 bg-white p-8 print:border-0 print:p-0">
      <div>
        <h1 className="text-xl font-semibold text-slate-950">{payment.organization.name}</h1>
        <p className="text-sm text-slate-700">Dues receipt {payment.receipt.receiptNumber}</p>
      </div>
      <dl>
        <div className={row}><dt>Received from</dt><dd>{payment.member.ptaHouseholdBilling?.displayName ?? formatPersonName(payment.member)}</dd></div>
        <div className={row}><dt>Payment date</dt><dd>{formatDate(payment.paymentDate, timeZone)}</dd></div>
        <div className={row}><dt>For</dt><dd>{payment.duesAccount?.name ?? "Dues"}</dd></div>
        <div className={row}><dt>Method</dt><dd>{method.find((item) => item.method === payment.method)?.label ?? paymentMethodLabels.get(payment.method) ?? formatEnumLabel(payment.method)}{payment.reference ? ` (${payment.reference})` : ""}</dd></div>
        <div className={row}><dt>Amount received</dt><dd>{formatCurrency(payment.amount)}</dd></div>
        {payment.corrections.map((correction) => (
          <div key={correction.id} className={row}><dt>{CORRECTION_LABEL[correction.kind]} {formatDate(correction.effectiveDate, timeZone)}</dt><dd>−{formatCurrency(correction.amount)}</dd></div>
        ))}
        {payment.corrections.length > 0 ? <div className={`${row} font-semibold`}><dt>Remaining</dt><dd>{formatCurrency(keptCents(payment) / 100)}</dd></div> : null}
      </dl>
      <p className="text-xs text-slate-600">Questions? Contact {payment.organization.name}{payment.organization.email || payment.organization.phone ? `: ${payment.organization.email || payment.organization.phone}` : ""}.</p>
      <div className="print:hidden"><PrintButton /></div>
    </main>
  );
}
