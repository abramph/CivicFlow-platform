"use client";

/** The server's warning that a payment is more than its charge, with the button that records it all the same. */
export function OverpaymentNotice({ message, busy, onConfirm, onCancel }: { message: string; busy: boolean; onConfirm: () => void; onCancel: () => void }) {
  return (
    <div role="alert" className="space-y-3 rounded-lg border border-amber-400 bg-amber-50 px-4 py-3 text-sm text-amber-950">
      <p>{message}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={onConfirm} className="rounded-lg bg-amber-700 px-3 py-1.5 text-sm font-semibold text-white hover:bg-amber-800 disabled:opacity-60">
          {busy ? "Recording..." : "The amount is right, record it"}
        </button>
        <button type="button" disabled={busy} onClick={onCancel} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-semibold text-slate-900 hover:bg-slate-50">
          Change the amount
        </button>
      </div>
    </div>
  );
}

export const isOverpayment = (payload: unknown) => (payload as { code?: string } | null)?.code === "OVERPAYMENT";
