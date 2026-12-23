"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { fieldClassName, helperTextClassName } from "@/components/forms/formStyles";
import { formatCurrency } from "@/lib/formatting";

/** Records money of a cash or check gift that was already paid back. */
export function OfflineGiftRefundForm({ contributionId, left, givenOn, today }: { contributionId: string; left: number; givenOn: string; today: string }) {
  const router = useRouter();
  // One key per opened form: pressing twice records one refund.
  const [requestKey, setRequestKey] = useState("");
  const [amount, setAmount] = useState(left.toFixed(2));
  const [refundedOn, setRefundedOn] = useState(today);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/giving/contributions/${contributionId}/refund`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount: Number(amount), reason, requestKey, offline: { refundedOn } }),
      });
      const payload = (await response.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!response.ok || !payload?.ok) {
        setError(payload?.error || "The refund could not be recorded.");
        return;
      }
      setRequestKey("");
      router.refresh();
    } catch {
      setError("No answer arrived. Press the button again: the refund is not recorded twice.");
    } finally {
      setBusy(false);
    }
  }

  if (!requestKey) {
    return (
      <button
        type="button"
        onClick={() => {
          setAmount(left.toFixed(2));
          setRequestKey(crypto.randomUUID());
        }}
        className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-900 hover:bg-slate-50"
      >
        Record a refund
      </button>
    );
  }
  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="grid gap-4 md:grid-cols-3">
        <label className="block space-y-1.5 text-sm font-medium text-slate-900">
          <span>Amount paid back</span>
          <input required type="number" min="0.01" max={left.toFixed(2)} step="0.01" className={fieldClassName} value={amount} onChange={(event) => setAmount(event.target.value)} />
          <span className={helperTextClassName}>At most {formatCurrency(left)}</span>
        </label>
        <label className="block space-y-1.5 text-sm font-medium text-slate-900">
          <span>Day it was paid back</span>
          <input required type="date" min={givenOn} max={today} className={fieldClassName} value={refundedOn} onChange={(event) => setRefundedOn(event.target.value)} />
          <span className={helperTextClassName}>The refund counts in the reports of this day. An earlier month&apos;s report changes if you choose a day in it.</span>
        </label>
        <label className="block space-y-1.5 text-sm font-medium text-slate-900">
          <span>Reason</span>
          <input required maxLength={500} className={fieldClassName} value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
      </div>
      {error ? <p role="alert" className="text-sm font-medium text-red-700">{error}</p> : null}
      <div className="flex gap-3">
        <button type="submit" disabled={busy} className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-800 disabled:bg-slate-400">
          {busy ? "Saving..." : "Record the refund"}
        </button>
        <button type="button" disabled={busy} onClick={() => setRequestKey("")} className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50">
          Cancel
        </button>
      </div>
    </form>
  );
}
