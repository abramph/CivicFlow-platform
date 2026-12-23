"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { fieldClassName, helperTextClassName } from "@/components/forms/formStyles";
import { isOverpayment, OverpaymentNotice } from "@/components/forms/OverpaymentNotice";
import { formatCurrency } from "@/lib/formatting";

type Mode = "REPLACE" | "REVERSAL" | "REFUND";

export function CorrectDuesPaymentForm({
  paymentId,
  keptCents,
  returnedCents,
  isCardPayment,
  today,
  original,
  methods,
}: {
  paymentId: string;
  keptCents: number;
  returnedCents: number;
  isCardPayment: boolean;
  today: string;
  original: { paymentDate: string; method: string; reference: string | null };
  methods: { method: string; label: string }[];
}) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode | "">("");
  const [amount, setAmount] = useState((keptCents / 100).toFixed(2));
  const [reason, setReason] = useState("");
  const [effectiveDate, setEffectiveDate] = useState(today);
  const [refundMethod, setRefundMethod] = useState("CASH");
  const [reference, setReference] = useState("");
  const [next, setNext] = useState({ amount: "", paymentDate: original.paymentDate, method: original.method, reference: original.reference ?? "" });
  // One key per opened form: pressing twice records one correction.
  const [requestKey, setRequestKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [overpayment, setOverpayment] = useState<string | null>(null);

  function open(value: Mode) {
    setMode(value);
    setRequestKey(crypto.randomUUID());
    setAmount((keptCents / 100).toFixed(2));
    setError(null);
    setOverpayment(null);
  }

  async function submit(confirmOverpayment = false) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/dues/payments/${paymentId}/corrections`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: mode === "REFUND" ? "REFUND" : "REVERSAL",
          amount: mode === "REPLACE" ? keptCents / 100 : Number(amount),
          reason,
          effectiveDate,
          requestKey,
          returnedSoFar: returnedCents / 100,
          ...(mode === "REFUND" ? { method: refundMethod, reference: reference || null } : {}),
          ...(mode === "REPLACE"
            ? { replacement: { amount: Number(next.amount), paymentDate: next.paymentDate, method: next.method, reference: next.reference || null }, confirmOverpayment }
            : {}),
        }),
      });
      const payload = (await response.json().catch(() => null)) as { ok?: boolean; error?: string; data?: { replacementPaymentId: string | null } } | null;
      if (!response.ok || !payload?.ok) {
        if (isOverpayment(payload)) setOverpayment(payload?.error ?? "");
        else setError(payload?.error || "The correction could not be saved.");
        return;
      }
      setMode("");
      setOverpayment(null);
      if (payload.data?.replacementPaymentId) router.push(`/dues/payments/${payload.data.replacementPaymentId}`);
      router.refresh();
    } catch {
      setError("Unable to connect. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  const choice = "rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-900 hover:bg-slate-50";
  if (!mode) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-slate-700">The payment itself is never changed. A correction is added to it and stays visible.</p>
        <div className="flex flex-wrap gap-2">
          {isCardPayment ? null : <button type="button" className={choice} onClick={() => open("REPLACE")}>Entered wrongly: replace it</button>}
          {isCardPayment ? null : <button type="button" className={choice} onClick={() => open("REVERSAL")}>Reverse it (bounced check, never received)</button>}
          <button type="button" className={choice} onClick={() => open("REFUND")}>Record a refund paid by cash or check</button>
        </div>
        {isCardPayment ? <p className={helperTextClassName}>To refund the card itself, do it in Stripe. Unestra records it here by itself.</p> : null}
      </div>
    );
  }

  const ready = reason.trim().length >= 3 && (mode === "REPLACE" ? Number(next.amount) > 0 : Number(amount) > 0);
  return (
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <p className="text-sm text-slate-700">
        {mode === "REPLACE"
          ? `The ${formatCurrency(keptCents / 100)} left of this payment is reversed, and the right payment is recorded in the same step.`
          : mode === "REVERSAL"
            ? "Use this when the money never stayed: a check that bounced or a payment that wasn't made."
            : "Use this when money was given back. The charge is owed again; waive it if nothing should be paid."}
      </p>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {mode === "REPLACE" ? (
          <>
            <label className="space-y-2 text-sm font-medium text-slate-900"><span>Right amount</span>
              <input required type="number" min="0.01" step="0.01" className={fieldClassName} value={next.amount} onChange={(event) => { setNext({ ...next, amount: event.target.value }); setOverpayment(null); }} />
            </label>
            <label className="space-y-2 text-sm font-medium text-slate-900"><span>Payment date</span>
              <input required type="date" max={today} className={fieldClassName} value={next.paymentDate} onChange={(event) => setNext({ ...next, paymentDate: event.target.value })} />
            </label>
            <label className="space-y-2 text-sm font-medium text-slate-900"><span>Method</span>
              <select className={fieldClassName} value={next.method} onChange={(event) => setNext({ ...next, method: event.target.value })}>
                {methods.map((row) => <option key={row.method} value={row.method}>{row.label}</option>)}
              </select>
            </label>
            <label className="space-y-2 text-sm font-medium text-slate-900"><span>Reference</span>
              <input className={fieldClassName} value={next.reference} onChange={(event) => setNext({ ...next, reference: event.target.value })} />
            </label>
          </>
        ) : (
          <>
            <label className="space-y-2 text-sm font-medium text-slate-900"><span>Amount</span>
              <input required type="number" min="0.01" max={(keptCents / 100).toFixed(2)} step="0.01" className={fieldClassName} value={amount} onChange={(event) => setAmount(event.target.value)} />
              <span className={helperTextClassName}>At most {formatCurrency(keptCents / 100)}</span>
            </label>
            <label className="space-y-2 text-sm font-medium text-slate-900"><span>Date</span>
              <input required type="date" max={today} className={fieldClassName} value={effectiveDate} onChange={(event) => setEffectiveDate(event.target.value)} />
              <span className={helperTextClassName}>It counts in the reports of this day. An earlier month&apos;s report changes if you choose a day in it.</span>
            </label>
            {mode === "REFUND" ? (
              <>
                <label className="space-y-2 text-sm font-medium text-slate-900"><span>Paid out by</span>
                  <select className={fieldClassName} value={refundMethod} onChange={(event) => setRefundMethod(event.target.value)}>
                    <option value="CASH">Cash</option>
                    <option value="CHECK">Check</option>
                  </select>
                </label>
                <label className="space-y-2 text-sm font-medium text-slate-900"><span>Check number</span>
                  <input className={fieldClassName} value={reference} onChange={(event) => setReference(event.target.value)} />
                </label>
              </>
            ) : null}
          </>
        )}
      </div>
      <label className="block space-y-2 text-sm font-medium text-slate-900"><span>Reason (required)</span>
        <input required minLength={3} maxLength={1000} className={fieldClassName} value={reason} onChange={(event) => setReason(event.target.value)} />
      </label>
      {error ? <p role="alert" className="text-sm text-red-700">{error}</p> : null}
      {overpayment !== null ? (
        <OverpaymentNotice message={overpayment} busy={busy} onConfirm={() => submit(true)} onCancel={() => setOverpayment(null)} />
      ) : (
        <div className="flex gap-2">
          <button type="submit" disabled={busy || !ready} className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-800 disabled:bg-slate-400">
            {busy ? "Saving..." : mode === "REPLACE" ? "Reverse and record the right payment" : mode === "REVERSAL" ? "Reverse" : "Record refund"}
          </button>
          <button type="button" disabled={busy} onClick={() => setMode("")} className={choice}>Cancel</button>
        </div>
      )}
    </form>
  );
}
