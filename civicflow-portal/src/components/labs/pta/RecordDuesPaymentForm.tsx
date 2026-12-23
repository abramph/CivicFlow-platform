"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTimeZone } from "@/components/OrganizationTime";
import { isOverpayment, OverpaymentNotice } from "@/components/forms/OverpaymentNotice";
import { todayIn } from "@/lib/calendar-dates";

/** `methods` are the ones the organization accepts, from its payment settings. */
export function RecordDuesPaymentForm({ householdId, chargeId, methods }: { householdId: string; chargeId: string; methods: { method: string; label: string }[] }) {
  const router = useRouter();
  const timeZone = useTimeZone();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState(methods.find((row) => row.method === "CHECK")?.method ?? methods[0]?.method ?? "");
  const [paymentDate, setPaymentDate] = useState(todayIn(timeZone));
  const [reference, setReference] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [overpayment, setOverpayment] = useState<string | null>(null);
  const [receipt, setReceipt] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  async function submit(confirmOverpayment = false) {
    setPending(true);
    setError(null);
    try {
      const res = await fetch(`/api/labs/pta/households/${householdId}/dues/${chargeId}/payments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amountCents: Math.round(Number(amount) * 100),
          method,
          paymentDate: paymentDate,
          reference: reference || null,
          confirmOverpayment,
          receipt,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        if (isOverpayment(data)) setOverpayment(data.error);
        else setError(data?.error || "Unable to record payment.");
        return;
      }
      setOpen(false);
      setOverpayment(null);
      setAmount("");
      setNotice(data.receipt?.message ?? "The payment was recorded.");
      router.refresh();
    } catch {
      setError("Unable to connect. Please try again.");
    } finally {
      setPending(false);
    }
  }

  if (!open) {
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => { setOpen(true); setNotice(null); }} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-semibold text-slate-900 hover:bg-slate-50">
          Record payment
        </button>
        {notice ? <span role="status" className="text-sm text-slate-700">{notice}</span> : null}
      </span>
    );
  }

  return (
    <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4">
      <div className="grid gap-3 md:grid-cols-2">
        <label className="space-y-1 text-sm font-medium text-slate-900">
          <span>Amount ($)</span>
          <input value={amount} onChange={(e) => { setAmount(e.target.value); setOverpayment(null); }} type="number" min={0} step="0.01" className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        </label>
        <label className="space-y-1 text-sm font-medium text-slate-900">
          <span>Method</span>
          <select value={method} onChange={(e) => setMethod(e.target.value)} className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
            {methods.map((m) => (
              <option key={m.method} value={m.method}>{m.label}</option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-sm font-medium text-slate-900">
          <span>Payment date</span>
          <input value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)} type="date" max={todayIn(timeZone)} className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        </label>
        <label className="space-y-1 text-sm font-medium text-slate-900">
          <span>Reference (optional)</span>
          <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Check #" className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        </label>
      </div>
      <label className="flex items-center gap-2 text-sm text-slate-900">
        <input type="checkbox" checked={receipt} onChange={(e) => setReceipt(e.target.checked)} />
        Give a receipt (sent by e-mail when there is an address)
      </label>
      {error ? <p className="text-sm text-red-700">{error}</p> : null}
      {overpayment !== null ? <OverpaymentNotice message={overpayment} busy={pending} onConfirm={() => submit(true)} onCancel={() => setOverpayment(null)} /> : null}
      <div className="flex gap-2">
        <button type="button" disabled={pending || !(Number(amount) > 0) || !method || overpayment !== null} onClick={() => submit()} className="rounded-lg bg-emerald-700 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-60">
          {pending ? "Recording..." : "Record payment"}
        </button>
        <button type="button" onClick={() => setOpen(false)} className="rounded-lg px-3 py-1.5 text-sm font-semibold text-slate-700 hover:bg-slate-100">
          Cancel
        </button>
      </div>
    </div>
  );
}
