"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { formatCurrency } from "@/lib/formatting";

/** Uses an account's credit for its open charges, or for one of them. Nothing uses credit by itself. */
export function ApplyDuesCreditButton({ memberId, chargeId = null, creditCents }: { memberId: string; chargeId?: string | null; creditCents: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function apply() {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(`/api/dues/members/${memberId}/credit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ duesChargeId: chargeId }),
      });
      const payload = (await response.json().catch(() => null)) as { ok?: boolean; error?: string; data?: { appliedCents: number } } | null;
      if (!response.ok || !payload?.ok) {
        setMessage(payload?.error || "The credit could not be used.");
        return;
      }
      setMessage(`${formatCurrency((payload.data?.appliedCents ?? 0) / 100)} of the credit was used.`);
      router.refresh();
    } catch {
      setMessage("Unable to connect. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button type="button" disabled={busy} onClick={apply} className="rounded-lg border border-emerald-600 bg-white px-3 py-1.5 text-sm font-semibold text-emerald-800 hover:bg-emerald-50 disabled:opacity-60">
        {busy ? "Working..." : chargeId ? `Use credit (${formatCurrency(creditCents / 100)}) for this charge` : `Use credit (${formatCurrency(creditCents / 100)}) for open charges`}
      </button>
      {message ? <span className="text-sm text-slate-700">{message}</span> : null}
    </span>
  );
}
