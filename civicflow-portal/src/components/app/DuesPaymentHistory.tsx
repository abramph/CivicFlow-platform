import Link from "next/link";
import { formatDate, formatCurrency, formatEnumLabel } from "@/lib/formatting";
import { paymentState, toCents, type DuesPaymentMoney } from "@/lib/dues-money";

export type HistoryPayment = DuesPaymentMoney & {
  id: string;
  paymentDate: Date;
  method: string;
  reference: string | null;
  providerDisputeStatus: string | null;
  receipt: { receiptNumber: string; deliveryStatus: string } | null;
};

const STATE_LABEL = { RECORDED: "Recorded", PARTLY_RETURNED: "Partly refunded or reversed", RETURNED: "Refunded or reversed", VOID: "Void" } as const;

/** What became of a payment, in words, with the amount that went back. */
export function duesPaymentStateText(payment: DuesPaymentMoney & { providerDisputeStatus?: string | null }): string {
  const state = paymentState(payment);
  const returned = toCents(payment.returnedAmount);
  const text = state === "PARTLY_RETURNED" ? `${formatCurrency(returned / 100)} refunded or reversed` : STATE_LABEL[state];
  const open = payment.providerDisputeStatus && !["won", "lost", "warning_closed"].includes(payment.providerDisputeStatus);
  return open ? `${text} · disputed by the payer's bank` : text;
}

/** Every dues payment of a household or member. A corrected one stays in the list. */
export function DuesPaymentHistory({ payments, timeZone, methodLabels = {} }: { payments: HistoryPayment[]; timeZone: string; methodLabels?: Record<string, string> }) {
  if (payments.length === 0) return <p className="text-sm text-slate-600">No dues payments have been recorded yet.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-sm">
        <thead className="bg-slate-50 text-left text-slate-700">
          <tr>
            <th className="px-4 py-3">Date</th>
            <th className="px-4 py-3">Method</th>
            <th className="px-4 py-3">Reference</th>
            <th className="px-4 py-3">Amount</th>
            <th className="px-4 py-3">Status</th>
            <th className="px-4 py-3">Receipt</th>
          </tr>
        </thead>
        <tbody>
          {payments.map((payment) => (
            <tr key={payment.id} className="border-t border-slate-100 text-slate-900">
              <td className="px-4 py-3">
                <Link href={`/dues/payments/${payment.id}`} className="text-emerald-700 hover:underline">{formatDate(payment.paymentDate, timeZone)}</Link>
              </td>
              <td className="px-4 py-3">{methodLabels[payment.method] ?? formatEnumLabel(payment.method)}</td>
              <td className="px-4 py-3">{payment.reference || "—"}</td>
              <td className="px-4 py-3">{formatCurrency(payment.amount)}</td>
              <td className="px-4 py-3">{duesPaymentStateText(payment)}</td>
              <td className="px-4 py-3">
                {payment.receipt ? (
                  <Link href={`/dues/payments/${payment.id}/receipt`} className="text-emerald-700 hover:underline">
                    {payment.receipt.receiptNumber}{payment.receipt.deliveryStatus === "SENT" ? " (sent)" : " (not sent)"}
                  </Link>
                ) : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
