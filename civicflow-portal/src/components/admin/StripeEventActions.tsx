"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/** Try again / mark resolved for one Stripe event. Both are audited server-side. */
export function StripeEventActions({ id, canRetry }: { id: string; canRetry: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [note, setNote] = useState("");
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  async function send(body: Record<string, string>) {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/admin/platform/stripe-events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, ...body }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; status?: string | null; reason?: string | null };
      if (!res.ok || !data.ok) {
        setMessage({ kind: "error", text: data.error ?? "That didn't work. Nothing was changed." });
      } else if (body.action === "retry") {
        const text =
          data.status === "PROCESSED"
            ? "Processed. It has left the list."
            : data.status === "NEEDS_REVIEW"
              ? `Still needs review: ${data.reason ?? "see the reason"}`
              : `Not processed: ${data.reason ?? "see the reason"}`;
        setMessage({ kind: data.status === "PROCESSED" ? "ok" : "error", text });
      } else {
        setMessage({ kind: "ok", text: "Marked resolved." });
        setResolving(false);
      }
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {canRetry ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => send({ action: "retry" })}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-900 hover:bg-slate-50 disabled:opacity-50"
          >
            Try again now
          </button>
        ) : null}
        <button
          type="button"
          disabled={busy}
          onClick={() => setResolving((value) => !value)}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-900 hover:bg-slate-50 disabled:opacity-50"
        >
          Mark resolved
        </button>
      </div>
      {resolving ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void send({ action: "resolve", note });
          }}
        >
          <label className="block text-xs font-medium text-slate-800">
            What was done? (kept in the audit log)
            <textarea
              value={note}
              onChange={(event) => setNote(event.target.value)}
              minLength={10}
              maxLength={1000}
              required
              rows={2}
              className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1 text-xs text-slate-950"
            />
          </label>
          <button type="submit" disabled={busy || note.trim().length < 10} className="rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50">
            Save
          </button>
        </form>
      ) : null}
      {message ? (
        <p role="status" className={message.kind === "ok" ? "text-xs text-emerald-800" : "text-xs text-red-800"}>
          {message.text}
        </p>
      ) : null}
    </div>
  );
}
