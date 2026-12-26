"use client";

import { useEffect, useState } from "react";
import { DISPLAY, type Display } from "./PtaVolunteerPaymentsManager";
import { useTimeZone } from "@/components/OrganizationTime";
import { formatMomentDate } from "@/lib/formatting";

export interface PaymentHousehold {
  id: string;
  name: string;
  active: boolean;
  requiredMinutes: number;
  completedMinutes: number;
  otherCreditMinutes: number;
  remainingMinutes: number;
  buyoutCents: number | null;
  fullBuyoutCents: number | null;
  paymentStatus: "BANK_PROCESSING" | "PAYMENT_PENDING" | "REQUIREMENT_MET" | "CHARGE_OUTSTANDING" | "NOTHING_PAID_FOR_REMAINING_HOURS";
  history: { kind: "purchase" | "charge"; id: string; status: string; display: Display; bankProcessing: boolean; method: string | null; cents: number; refundedCents: number; date: string }[];
  actions: { recordOffline: boolean; refund: boolean; settle: boolean };
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const hours = (minutes: number) => `${Math.round((minutes / 60) * 100) / 100}h`;
const PAYMENT_STATUS: Record<PaymentHousehold["paymentStatus"], string> = {
  BANK_PROCESSING: "A bank payment is still processing. Nothing can be settled or recorded until it finishes.",
  PAYMENT_PENDING: "An online payment isn't settled yet (see Payments to settle).",
  REQUIREMENT_MET: "Requirement met.",
  CHARGE_OUTSTANDING: "A leftover-hour charge is outstanding.",
  NOTHING_PAID_FOR_REMAINING_HOURS: "Remaining hours not paid for.",
};

/** Finds a family of this organization by name, and shows where it stands. */
export function PtaVolunteerHouseholdPicker({ periodId, onSelect }: { periodId: string; onSelect?: (household: PaymentHousehold | null) => void }) {
  const timeZone = useTimeZone();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PaymentHousehold[]>([]);
  const [more, setMore] = useState(false);
  const [chosen, setChosen] = useState<PaymentHousehold | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const text = query.trim();
    if (text.length < 2 || chosen?.name === text) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/labs/pta/volunteer-hours/periods/${periodId}/households?q=${encodeURIComponent(text)}`, { signal: controller.signal });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok) {
          setError(data?.error || "Families can't be searched right now.");
          return;
        }
        setError(null);
        setResults(data.data.results);
        setMore(data.data.more);
      } catch {
        if (!controller.signal.aborted) setError("Families can't be searched right now.");
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, periodId, chosen]);

  const choose = (household: PaymentHousehold | null) => {
    setChosen(household);
    setResults([]);
    if (household) setQuery(household.name);
    onSelect?.(household);
  };

  return (
    <div className="space-y-2">
      <label className="block space-y-1 text-sm font-medium text-slate-900">
        <span>Family</span>
        <input
          role="combobox"
          aria-expanded={results.length > 0}
          aria-controls="household-results"
          value={query}
          placeholder="Type the family's name"
          onChange={(e) => {
            setQuery(e.target.value);
            if (chosen) choose(null);
          }}
          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
        />
      </label>
      {error ? (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      ) : null}
      {results.length > 0 ? (
        <ul id="household-results" role="listbox" className="divide-y divide-slate-200 rounded-lg border border-slate-200 text-sm">
          {results.map((h) => (
            <li key={h.id} role="option" aria-selected={false}>
              <button type="button" onClick={() => choose(h)} className="w-full px-3 py-2 text-left hover:bg-slate-50">
                {h.name}
                {h.active ? "" : " (inactive)"} · {hours(h.remainingMinutes)} remaining
              </button>
            </li>
          ))}
          {more ? <li className="px-3 py-2 text-xs text-slate-600">More families match. Type more of the name.</li> : null}
        </ul>
      ) : null}
      {chosen ? (
        <div className="space-y-1 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-900">
          <p className="font-semibold">{chosen.name}</p>
          <p>
            Required {hours(chosen.requiredMinutes)} · completed {hours(chosen.completedMinutes)}
            {chosen.otherCreditMinutes > 0 ? ` · bought or credited ${hours(chosen.otherCreditMinutes)}` : ""} · remaining {hours(chosen.remainingMinutes)}
          </p>
          <p>
            Buyout for the remaining hours: {chosen.buyoutCents != null ? money(chosen.buyoutCents) : "no price available"}
            {chosen.fullBuyoutCents != null ? ` · full buyout ${money(chosen.fullBuyoutCents)}` : ""}
          </p>
          <p>{PAYMENT_STATUS[chosen.paymentStatus]}</p>
          {chosen.history.length > 0 ? (
            <ul className="list-disc pl-5 text-xs text-slate-700">
              {chosen.history.map((p) => (
                <li key={p.id}>
                  {formatMomentDate(p.date, timeZone)} · {p.kind === "charge" ? "leftover-hour charge" : "buyout"} · {money(p.cents)}
                  {p.method && p.method !== "STRIPE" ? ` · ${p.method.replace("_", " ").toLowerCase()}` : ""} · {p.bankProcessing ? "Bank still processing" : p.kind === "charge" && p.display === "UNRESOLVED" ? "Outstanding" : DISPLAY[p.display]}
                  {p.refundedCents > 0 ? ` · ${money(p.refundedCents)} refunded` : ""}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-slate-600">No payments in this period.</p>
          )}
          <p className="text-xs text-slate-600">
            What you can do:{" "}
            {[
              chosen.actions.recordOffline ? "record a cash or check payment" : null,
              chosen.actions.settle ? "settle its online payment (under Payments to settle)" : null,
              chosen.actions.refund ? "refund a payment (under Payment history)" : null,
            ]
              .filter(Boolean)
              .join("; ") || "nothing right now"}
            .
          </p>
        </div>
      ) : null}
    </div>
  );
}
