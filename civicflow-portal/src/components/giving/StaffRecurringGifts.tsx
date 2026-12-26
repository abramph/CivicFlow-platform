"use client";

import { useState } from "react";
import { formatCurrency, formatEnumLabel, formatMomentDate } from "@/lib/formatting";
import { useTimeZone } from "@/components/OrganizationTime";

interface RunningGift {
  id: string;
  donor: string;
  fundName: string;
  amount: number;
  frequency: string;
  status: string;
  cancellationRequestedAt: string | null;
}

/** Staff can stop a donor's recurring gift, and see the ones a donor asked to
 * stop that Stripe hasn't confirmed. */
export function StaffRecurringGifts() {
  const timeZone = useTimeZone();
  const [gifts, setGifts] = useState<RunningGift[] | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  async function call(url: string, method = "GET") {
    const response = await fetch(url, { method });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.ok) throw new Error(result?.error ?? "Something went wrong. Please try again.");
    return result.data;
  }
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try {
      await work();
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : "Something went wrong. Please try again.", error: true });
    }
    try {
      setGifts(await call("/api/giving/recurring"));
    } catch (error) {
      setMessage((current) => current ?? { text: error instanceof Error ? error.message : "Unable to load recurring gifts.", error: true });
    }
    setBusy(false);
  }

  return (
    <section className="border-t border-slate-100 pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-slate-900">Recurring gifts</h3>
        <button type="button" disabled={busy} onClick={() => run(async () => {})} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-900 hover:bg-slate-50 disabled:opacity-50">
          {gifts ? "Refresh" : "Show recurring gifts"}
        </button>
      </div>
      <p className="text-xs text-slate-500">
        Cancelling stops a donor&apos;s future gifts and tells them by email. It does not change their membership or dues, and it does not refund past gifts.
      </p>
      {message ? (
        <p role="status" className={`mt-2 text-sm font-medium ${message.error ? "text-red-700" : "text-emerald-700"}`}>
          {message.text}
        </p>
      ) : null}
      {gifts?.length === 0 ? <p className="mt-2 text-sm text-slate-600">No recurring gifts are running.</p> : null}
      <ul className="mt-2 divide-y divide-slate-100">
        {gifts?.map((gift) => (
          <li key={gift.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
            <span className="text-slate-800">
              {gift.donor}: {formatCurrency(gift.amount)} {gift.frequency.toLowerCase()} to {gift.fundName} · {gift.status === "CANCELLED" ? "Cancellation not finished" : gift.status === "PENDING_SETUP" ? "Setup not finished" : formatEnumLabel(gift.status)}
              {gift.cancellationRequestedAt ? (
                <span className="block text-xs font-semibold text-amber-800">
                  Cancellation requested on {formatMomentDate(gift.cancellationRequestedAt, timeZone)}, not confirmed. If trying again doesn&apos;t help, stop it in your Stripe account.
                </span>
              ) : null}
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                confirming === gift.id
                  ? run(async () => {
                      await call(`/api/giving/recurring/${gift.id}/cancel`, "POST");
                      setConfirming(null);
                      setMessage({ text: "Cancelled. Stripe confirmed it.", error: false });
                    })
                  : setConfirming(gift.id)
              }
              className="rounded-lg border border-red-300 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
            >
              {confirming === gift.id ? "Yes, cancel this donor's gift" : "Cancel"}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
