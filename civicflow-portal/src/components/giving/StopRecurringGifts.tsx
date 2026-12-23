"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { formatCurrency, formatEnumLabel, formatMomentDate } from "@/lib/formatting";
import { useTimeZone } from "@/components/OrganizationTime";

export interface RecurringGiftView {
  id: string;
  organizationId: string;
  organizationName: string;
  fundName: string;
  amount: number;
  frequency: string;
  status: string;
  cancelledAt: string | null;
  cancellationRequestedAt: string | null;
}

export function StopRecurringGifts({ gifts }: { gifts: RecurringGiftView[] }) {
  const timeZone = useTimeZone();
  const router = useRouter();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function stop(gift: RecurringGiftView) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/giving/my-recurring/${gift.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ organizationId: gift.organizationId, action: "cancel" }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) setError(result?.error ?? "We couldn't confirm the cancellation. Please try again.");
      else setConfirming(null);
    } catch {
      setError("We couldn't confirm the cancellation. Check your connection and try again.");
    } finally {
      setBusy(false);
      router.refresh();
    }
  }

  if (gifts.length === 0) {
    return <p className="rounded-xl border border-slate-200 bg-white px-4 py-6 text-sm text-slate-600">You have no recurring gifts.</p>;
  }
  return (
    <div className="space-y-3">
      {error ? (
        <p role="alert" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </p>
      ) : null}
      {gifts.map((gift) => {
        const over = !gift.cancellationRequestedAt && (gift.status === "CANCELLED" || gift.status === "COMPLETED");
        return (
          <div key={gift.id} className="space-y-2 rounded-xl border border-slate-200 bg-white p-4 text-sm">
            <p className="font-semibold text-slate-900">
              {formatCurrency(gift.amount)} {gift.frequency.toLowerCase()} to {gift.fundName}, {gift.organizationName}
            </p>
            <p className={gift.cancellationRequestedAt ? "font-medium text-amber-800" : "text-slate-600"}>
              {over
                ? `${formatEnumLabel(gift.status)}${gift.cancelledAt ? ` on ${formatMomentDate(gift.cancelledAt, timeZone)}` : ""}`
                : gift.cancellationRequestedAt
                  ? `Cancellation requested on ${formatMomentDate(gift.cancellationRequestedAt, timeZone)}, not confirmed yet. Payments may continue until it is.`
                  : gift.status === "PENDING_SETUP" ? "Setup not finished" : formatEnumLabel(gift.status)}
            </p>
            {over ? null : confirming === gift.id ? (
              <div className="flex gap-2">
                <button type="button" disabled={busy} onClick={() => stop(gift)} className="rounded-lg bg-red-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-800 disabled:opacity-50">
                  {busy ? "Cancelling…" : "Yes, cancel this gift"}
                </button>
                <button type="button" disabled={busy} onClick={() => setConfirming(null)} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-900 hover:bg-slate-50 disabled:opacity-50">
                  Keep giving
                </button>
              </div>
            ) : (
              <button type="button" disabled={busy} onClick={() => setConfirming(gift.id)} className="rounded-lg border border-red-300 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50">
                {gift.cancellationRequestedAt ? "Try to cancel again" : "Cancel gift"}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
