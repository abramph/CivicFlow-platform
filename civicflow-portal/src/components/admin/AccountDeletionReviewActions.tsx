"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/** Record how a held account deletion was dealt with (audited server-side). */
export function AccountDeletionReviewActions({ id }: { id: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function resolve() {
    setBusy(true);
    setError(null);
    const res = await fetch("/api/admin/platform/account-deletions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "resolve", id, note }),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    setBusy(false);
    if (!res.ok || !data.ok) setError(data.error ?? "That didn't work. Nothing was changed.");
    else router.refresh();
  }

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="text-xs font-semibold text-slate-700 hover:underline">
        Record how this was dealt with
      </button>
    );
  }
  return (
    <div className="space-y-2">
      <textarea
        value={note}
        onChange={(e) => setNote(e.target.value)}
        rows={3}
        className="w-full rounded border border-slate-300 p-2 text-xs"
        placeholder="What was checked at Stripe and what the person was told (at least 10 characters)"
      />
      <button
        type="button"
        disabled={busy || note.trim().length < 10}
        onClick={resolve}
        className="rounded bg-slate-900 px-3 py-1 text-xs font-semibold text-white disabled:opacity-50"
      >
        Save
      </button>
      {error ? <p className="text-xs text-red-700">{error}</p> : null}
    </div>
  );
}
