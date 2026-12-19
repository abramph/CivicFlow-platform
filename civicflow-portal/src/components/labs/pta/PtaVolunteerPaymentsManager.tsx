"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type Confirmation = "STRIPE" | "OFFLINE" | "OFFICER_UNVERIFIED";

export interface VolunteerPayments {
  toSettle: { kind: "purchase" | "charge"; id: string; family: string; cents: number; since: string; state: "ACCOUNT_LOST" | "BANK_PROCESSING" | "UNCONFIRMED" }[];
  unfinishedRefunds: { purchaseId: string; family: string; cents: number; minutes: number }[];
  failedRefunds: { purchaseId: string; refundId: string; family: string; cents: number }[];
  history: {
    id: string;
    family: string;
    status: "PENDING" | "COMPLETED" | "FAILED" | "REFUNDED";
    method: string;
    reference: string | null;
    minutes: number;
    cents: number;
    refundedMinutes: number;
    refundedCents: number;
    unconfirmedRefundCents: number;
    failedRefundCents: number;
    confirmation: Confirmation;
    needsReview: boolean;
    bankProcessing: boolean;
    date: string;
  }[];
  charges: {
    id: string;
    family: string;
    status: "PENDING" | "PARTIAL" | "PAID" | "VOID";
    method: string | null;
    reference: string | null;
    cents: number;
    paidCents: number;
    refundedCents: number;
    confirmation: Confirmation | null;
    needsReview: boolean;
    date: string;
  }[];
  truncated: boolean;
  dailyCheck: { on: boolean; lastSuccessAt: string | null; lastStatus: string | null };
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const hours = (minutes: number) => `${minutes / 60}h`;
const day = (iso: string) => iso.slice(0, 10);

const STATE = {
  ACCOUNT_LOST: "Can't be checked: the Stripe account it used is no longer connected. The family can't pay again until you settle this.",
  BANK_PROCESSING: "The bank is still processing this payment. It usually settles by itself.",
  UNCONFIRMED: "Not confirmed yet. Choose either answer to check with Stripe; Stripe's answer is the one that counts.",
};
const STATUS = { PENDING: "Not finished, not confirmed", COMPLETED: "Paid", FAILED: "Not paid (page closed or replaced)", REFUNDED: "Refunded" };
const CHARGE_STATUS = { PENDING: "Outstanding", PARTIAL: "Partly paid, rest outstanding", PAID: "Paid", VOID: "Cancelled" };
/** How a paid payment is known to be paid. */
const CONFIRMED = { STRIPE: "confirmed by Stripe", OFFLINE: "recorded by an officer", OFFICER_UNVERIFIED: "entered by an officer, NOT confirmed by Stripe" };
const method = (m: string | null) => (m ?? "").replace("_", " ").toLowerCase();

const field = "w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm";
const button = "rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-900 hover:bg-slate-50 disabled:opacity-50";

/** Payment history for a period, plus payments and refunds whose outcome an officer has to settle. */
export function PtaVolunteerPaymentsManager({ periodId, payments, canRefund }: { periodId: string; payments: VolunteerPayments; canRefund: boolean }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const value = (key: string) => form[key] ?? "";
  const input = (key: string, label: string, placeholder = "") => (
    <label className="block flex-1 space-y-1 text-xs font-medium text-slate-900">
      <span>{label}</span>
      <input value={value(key)} placeholder={placeholder} onChange={(e) => setForm({ ...form, [key]: e.target.value })} className={field} />
    </label>
  );

  async function send(path: string, body: object, done: (data: Record<string, unknown>) => string) {
    setPending(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/labs/pta/volunteer-hours/periods/${periodId}/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        setMessage({ text: data?.error || "That didn't work. Reload the page and check before trying again.", error: true });
        return;
      }
      setMessage({ text: done(data.data), error: false });
      setForm({});
      router.refresh();
    } catch {
      setMessage({ text: "The answer was lost. Reload the page and check before trying again.", error: true });
    } finally {
      setPending(false);
    }
  }

  const { toSettle, unfinishedRefunds, failedRefunds, history, charges, truncated, dailyCheck } = payments;
  return (
    <div className="space-y-5">
      {message ? (
        <p role={message.error ? "alert" : "status"} className={`text-sm font-medium ${message.error ? "text-red-700" : "text-emerald-700"}`}>
          {message.text}
        </p>
      ) : null}

      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-slate-900">Payments to settle</h3>
        {toSettle.length + unfinishedRefunds.length + failedRefunds.length === 0 ? <p className="text-sm text-slate-600">Nothing to settle.</p> : null}
        {toSettle.map((p) => (
          <div key={p.id} className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-slate-900">
            <p className="font-semibold">
              {p.family}: {money(p.cents)}, started {day(p.since)}
            </p>
            <p>{STATE[p.state]}</p>
            {p.state === "ACCOUNT_LOST" ? (
              <p>
                Sign in to the organization&apos;s own Stripe dashboard and look for this amount and date. If you can&apos;t find a clear answer, leave it and ask
                Stripe support.
              </p>
            ) : null}
            {canRefund ? (
              <div className="flex flex-wrap items-end gap-2">
                {input(`${p.id}:evidence`, "What you checked, and what it showed")}
                {input(`${p.id}:payment`, "Stripe payment ID (if paid)", "pi_…")}
                {(["PAID", "NOT_PAID"] as const).map((outcome) => (
                  <button
                    key={outcome}
                    type="button"
                    className={button}
                    disabled={pending || value(`${p.id}:evidence`).trim().length < 10}
                    onClick={() =>
                      send(
                        "payments/settle",
                        { kind: p.kind, id: p.id, outcome, evidence: value(`${p.id}:evidence`), stripePaymentId: value(`${p.id}:payment`) || null },
                        (d) =>
                          d.result === "NEEDS_REVIEW"
                            ? "Stripe received this payment, but it couldn't be credited. It is on the review list; nothing was changed."
                            : `${d.settledBy === "stripe" ? "Stripe confirmed" : "Recorded"}: ${d.result === "PAID" ? (d.alreadyRecorded ? "paid. It was already credited" : "paid, and credited to the family") : "not paid. The family can pay again"}.`
                      )
                    }
                  >
                    {outcome === "PAID" ? "It was paid" : "It was not paid"}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ))}
        {unfinishedRefunds.map((r) => (
          <div key={r.purchaseId} className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-slate-900">
            <p className="font-semibold">
              {r.family}: refund of {money(r.cents)} and {hours(r.minutes)} is unfinished
            </p>
            <p>Look in Stripe whether this refund was sent. Nothing here sends it again.</p>
            {canRefund ? (
              <div className="flex flex-wrap items-end gap-2">
                {input(`${r.purchaseId}:evidence`, "What you checked, and what it showed")}
                {input(`${r.purchaseId}:refund`, "Stripe refund ID (if sent)", "re_…")}
                {(["SENT", "NOT_SENT"] as const).map((outcome) => (
                  <button
                    key={outcome}
                    type="button"
                    className={button}
                    disabled={pending || value(`${r.purchaseId}:evidence`).trim().length < 10}
                    onClick={() =>
                      send(
                        "payments/settle-refund",
                        { purchaseId: r.purchaseId, outcome, evidence: value(`${r.purchaseId}:evidence`), stripeRefundId: value(`${r.purchaseId}:refund`) || null },
                        () => (outcome === "SENT" ? "Refund recorded, and the hours were taken back." : "Refund cancelled here. You can start it again below.")
                      )
                    }
                  >
                    {outcome === "SENT" ? "It was sent" : "It was not sent"}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ))}
        {failedRefunds.map((r) => (
          <div key={r.refundId} className="space-y-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-slate-900">
            <p className="font-semibold">
              {r.family}: refund of {money(r.cents)} failed in Stripe
            </p>
            <p>The family didn&apos;t get this money, but its hours were taken back. Recording the failure gives the hours back; then refund it again, or pay it another way.</p>
            {canRefund ? (
              <div className="flex flex-wrap items-end gap-2">
                {input(`${r.refundId}:evidence`, "What you checked, and what it showed")}
                <button
                  type="button"
                  className={button}
                  disabled={pending || value(`${r.refundId}:evidence`).trim().length < 10}
                  onClick={() =>
                    send(
                      "payments/settle-refund",
                      { purchaseId: r.purchaseId, outcome: "FAILED", evidence: value(`${r.refundId}:evidence`), stripeRefundId: r.refundId },
                      () => "Failed refund recorded. The hours and the amount are back on the purchase."
                    )
                  }
                >
                  Record that this refund failed
                </button>
              </div>
            ) : null}
          </div>
        ))}
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-slate-900">Payment history</h3>
        {history.length === 0 ? <p className="text-sm text-slate-600">No payments yet.</p> : null}
        {history.map((p) => {
          const leftCents = p.cents - p.refundedCents;
          const leftMinutes = p.minutes - p.refundedMinutes;
          const refundable = canRefund && p.status === "COMPLETED" && leftCents > 0 && leftMinutes > 0 && !unfinishedRefunds.some((r) => r.purchaseId === p.id);
          const amount = Math.round(Number(value(`${p.id}:amount`) || leftCents / 100) * 100);
          const madeInStripe = p.method === "STRIPE" ? value(`${p.id}:made`).trim() : "";
          const minutes = Math.round(Number(value(`${p.id}:hours`) || leftMinutes / 60) * 60);
          return (
            <details key={p.id} className="rounded-lg border border-slate-200 p-3 text-sm text-slate-900">
              <summary className="cursor-pointer">
                {day(p.date)} · {p.family} · {hours(p.minutes)} · {money(p.cents)} · {method(p.method)}
                {p.reference ? ` #${p.reference}` : ""} · {p.bankProcessing ? "Bank still processing" : STATUS[p.status]}
                {p.status === "COMPLETED" || p.status === "REFUNDED" ? ` (${CONFIRMED[p.confirmation]})` : ""}
                {p.refundedCents - p.unconfirmedRefundCents - p.failedRefundCents > 0 ? ` · ${money(p.refundedCents - p.unconfirmedRefundCents - p.failedRefundCents)} refunded` : ""}
                {p.unconfirmedRefundCents > 0 ? ` · refund of ${money(p.unconfirmedRefundCents)} not finished` : ""}
                {p.failedRefundCents > 0 ? ` · refund of ${money(p.failedRefundCents)} failed, needs action` : ""}
                {p.needsReview ? " · needs review" : ""}
              </summary>
              <p className="mt-2 text-xs text-slate-600">Payment {p.id}</p>
              {refundable ? (
                <div className="mt-2 space-y-2">
                  <div className="flex flex-wrap items-end gap-2">
                    {input(`${p.id}:amount`, "Refund amount ($)", (leftCents / 100).toFixed(2))}
                    {input(`${p.id}:hours`, "Hours to take back", String(leftMinutes / 60))}
                    {input(`${p.id}:reason`, "Reason (at least 10 characters)")}
                    {p.method === "STRIPE" ? input(`${p.id}:made`, "Only if already refunded in Stripe: refund ID", "re_…") : null}
                    <button
                      type="button"
                      className={button}
                      disabled={pending || value(`${p.id}:reason`).trim().length < 10 || !(amount > 0 && amount <= leftCents) || !(minutes > 0 && minutes <= leftMinutes)}
                      onClick={() =>
                        send(
                          madeInStripe ? "payments/settle-refund" : `purchases/${p.id}/refund`,
                          madeInStripe
                            ? { purchaseId: p.id, outcome: "SENT", evidence: value(`${p.id}:reason`), stripeRefundId: madeInStripe, refundMinutes: minutes, refundAmountCents: amount }
                            : { refundAmountCents: amount, refundMinutes: minutes, refundedSoFarCents: p.refundedCents, reason: value(`${p.id}:reason`) },
                          () => `Refund of ${money(amount)} recorded, and ${hours(minutes)} taken back.`
                        )
                      }
                    >
                      {madeInStripe ? `Record the ${money(amount)} refund made in Stripe` : p.method === "STRIPE" ? `Refund ${money(amount)} through Stripe` : `Reverse ${money(amount)}`}
                    </button>
                  </div>
                  {p.method === "STRIPE" ? null : (
                    <p className="text-xs text-slate-600">This corrects the record only. Give the money back yourself, or use it to undo an entry made by mistake.</p>
                  )}
                </div>
              ) : null}
            </details>
          );
        })}
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-slate-900">Leftover-hour charges</h3>
        {charges.length === 0 ? <p className="text-sm text-slate-600">No charges.</p> : null}
        {charges.map((c) => (
          <p key={c.id} className="rounded-lg border border-slate-200 p-3 text-sm text-slate-900">
            {day(c.date)} · {c.family} · {money(c.cents)} · {CHARGE_STATUS[c.status]}
            {c.status === "PARTIAL" ? ` (${money(c.paidCents)} paid)` : ""}
            {c.status === "PAID" ? ` · ${method(c.method)}${c.reference ? ` #${c.reference}` : ""}${c.confirmation ? ` (${CONFIRMED[c.confirmation]})` : ""}` : ""}
            {c.refundedCents > 0 ? ` · ${money(c.refundedCents)} refunded` : ""}
            {c.needsReview ? " · needs review" : ""}
          </p>
        ))}
      </section>

      {truncated ? <p className="text-xs font-medium text-amber-800">Only the latest 200 payments and 200 charges are shown.</p> : null}

      <p className="text-xs text-slate-600">
        Daily check with Stripe: {dailyCheck.on ? "on" : "off"}.{" "}
        {dailyCheck.lastSuccessAt ? `Last finished ${day(dailyCheck.lastSuccessAt)}.` : "It has not run yet."}
        {dailyCheck.lastStatus && !["SUCCEEDED", "RUNNING"].includes(dailyCheck.lastStatus) ? " The last run had a problem; tell Unestra support." : ""}
      </p>
    </div>
  );
}
