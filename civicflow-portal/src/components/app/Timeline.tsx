"use client";

import { formatDate, formatDateTime } from "@/lib/formatting";
import { useTimeZone } from "@/components/OrganizationTime";

export type TimelineEntry = {
  id: string;
  title: string;
  description?: string | null;
  occurredAt: Date | string;
  eventTypeLabel: string;
  /** The entry stands for a whole day, e.g. the date of a gift. */
  isDay?: boolean;
};

export function Timeline({ entries, emptyMessage = "No activity recorded yet." }: { entries: TimelineEntry[]; emptyMessage?: string }) {
  const timeZone = useTimeZone();
  if (entries.length === 0) {
    return <p className="text-sm text-slate-600">{emptyMessage}</p>;
  }
  return (
    <ol className="space-y-3">
      {entries.map((entry) => (
        <li key={entry.id} className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-sm font-semibold text-slate-950">{entry.title}</p>
          <p className="mt-1 text-xs text-slate-700">
            {entry.eventTypeLabel} &middot; {(entry.isDay ? formatDate : formatDateTime)(entry.occurredAt, timeZone)}
          </p>
          {entry.description ? <p className="mt-2 whitespace-pre-wrap text-sm text-slate-800">{entry.description}</p> : null}
        </li>
      ))}
    </ol>
  );
}
