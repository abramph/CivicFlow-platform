"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";

export function DuesReceiptButton({ paymentId, receipt, canWrite }: { paymentId: string; receipt: { receiptNumber: string } | null; canWrite: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function post(send: boolean) {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(`/api/dues/payments/${paymentId}/receipt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ send }),
      });
      const payload = (await response.json().catch(() => null)) as { ok?: boolean; error?: string; data?: { message: string } } | null;
      setMessage(payload?.ok ? (payload.data?.message ?? "Done.") : payload?.error || "The receipt could not be made.");
      router.refresh();
    } catch {
      setMessage("Unable to connect. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  const button = "rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-semibold text-slate-900 hover:bg-slate-50 disabled:opacity-60";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {receipt ? <Link href={`/dues/payments/${paymentId}/receipt`} className={button}>Print receipt</Link> : null}
      {canWrite && !receipt ? <button type="button" disabled={busy} onClick={() => post(false)} className={button}>Make a receipt</button> : null}
      {canWrite ? <button type="button" disabled={busy} onClick={() => post(true)} className={button}>{busy ? "Working..." : "E-mail the receipt"}</button> : null}
      {message ? <span className="text-sm text-slate-700" role="status">{message}</span> : null}
    </div>
  );
}
