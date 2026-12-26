"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { SchedulerStatus } from "@/lib/scheduler/admin";
import { formatDateTime, PLATFORM_TIME_ZONE } from "@/lib/calendar-dates";

type Job = SchedulerStatus["jobs"][number];

function formatInterval(seconds: number) {
  if (seconds % 86400 === 0) return `${seconds / 86400} day${seconds === 86400 ? "" : "s"}`;
  if (seconds % 3600 === 0) return `${seconds / 3600} h`;
  return `${Math.round(seconds / 60)} min`;
}

function formatWhen(iso: string | null) {
  return iso ? formatDateTime(iso, PLATFORM_TIME_ZONE) : "Never";
}

function stateOf(job: Job): { label: string; className: string } {
  if (job.paused) return { label: "Paused", className: "bg-slate-200 text-slate-700" };
  if (job.running) return { label: "Running", className: "bg-sky-100 text-sky-800" };
  if (!job.enabled) return { label: "Off", className: "bg-slate-200 text-slate-700" };
  if (job.consecutiveFailures > 0) return { label: `Failing (${job.consecutiveFailures})`, className: "bg-red-100 text-red-800" };
  if (job.overdue) return { label: "Overdue", className: "bg-amber-100 text-amber-800" };
  return { label: "On", className: "bg-emerald-100 text-emerald-800" };
}

export function SchedulerPanel({ status }: { status: SchedulerStatus }) {
  const router = useRouter();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  async function send(job: Job, body: Record<string, unknown>, success: string) {
    setBusyKey(job.key);
    setMessage(null);
    try {
      const res = await fetch("/api/admin/platform/scheduler", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: job.key, ...body }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        setMessage({ kind: "error", text: data?.error ?? "The request failed." });
      } else {
        setMessage({ kind: "ok", text: data.status === "SKIPPED" ? `${job.title}: not run (${String(data.reason).replace(/_/g, " ")}).` : success });
      }
    } catch {
      setMessage({ kind: "error", text: "The request failed." });
    } finally {
      setBusyKey(null);
      router.refresh();
    }
  }

  function toggleEnabled(job: Job) {
    if (!job.enabled) {
      const backlog = job.backlog;
      const lines = [
        `Turn on "${job.title}"? It will run every ${formatInterval(job.intervalSeconds)}.`,
        backlog ? `Its first run would act on ${backlog.wouldProcess} waiting item(s).` : "This job has no backlog preview: check what is waiting before continuing.",
        backlog && backlog.heldBack > 0 ? `${backlog.heldBack} older item(s) are held back and will not be sent.` : "",
        job.caution ?? "",
      ].filter(Boolean);
      if (!window.confirm(lines.join("\n\n"))) return;
    }
    void send(job, { action: "update", enabled: !job.enabled }, `${job.title}: ${job.enabled ? "turned off" : "turned on"}.`);
  }

  function togglePaused(job: Job) {
    void send(job, { action: "update", paused: !job.paused }, `${job.title}: ${job.paused ? "resumed" : "paused"}.`);
  }

  function runNow(job: Job) {
    const count = job.backlog?.wouldProcess ?? 0;
    const lines = [
      `Run "${job.title}" once now?`,
      job.backlog ? `It would act on ${count} waiting item(s).` : "This job has no backlog preview.",
      job.communicates ? "This job sends real messages." : "",
      job.caution ?? "",
    ].filter(Boolean);
    if (!window.confirm(lines.join("\n\n"))) return;
    void send(job, { action: "run", acknowledgedBacklog: count }, `${job.title}: run finished.`);
  }

  return (
    <div className="space-y-4">
      <p className={`rounded-md px-3 py-2 text-sm ${status.timerEnabled ? "bg-emerald-50 text-emerald-900" : "bg-amber-50 text-amber-900"}`}>
        {status.timerEnabled
          ? "The scheduler timer is running in this deployment. Only jobs switched on below are started by it."
          : "The scheduler timer is not running in this deployment (SCHEDULER_TIMER_ENABLED is not set). Jobs switched on below will not start until it is."}
      </p>
      {message ? (
        <p role="status" className={`rounded-md px-3 py-2 text-sm ${message.kind === "ok" ? "bg-emerald-50 text-emerald-900" : "bg-red-50 text-red-900"}`}>
          {message.text}
        </p>
      ) : null}
      <div className="overflow-x-auto">
        <table className="min-w-full text-sm">
          <thead className="bg-slate-50 text-left text-slate-700">
            <tr>
              <th scope="col" className="px-4 py-3">Job</th>
              <th scope="col" className="px-4 py-3">State</th>
              <th scope="col" className="px-4 py-3">Every</th>
              <th scope="col" className="px-4 py-3">Waiting now</th>
              <th scope="col" className="px-4 py-3">Last success</th>
              <th scope="col" className="px-4 py-3">Last run</th>
              <th scope="col" className="px-4 py-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            {status.jobs.map((job) => {
              const state = stateOf(job);
              const last = job.recentRuns[0];
              const busy = busyKey === job.key;
              return (
                <tr key={job.key} className="border-t border-slate-100 align-top">
                  <td className="px-4 py-3">
                    <div className="font-semibold text-slate-900">{job.title}</div>
                    <div className="text-slate-600">{job.purpose}</div>
                    {job.caution ? <div className="mt-1 text-amber-800">{job.caution}</div> : null}
                    <code className="text-xs text-slate-500">{job.key}</code>
                  </td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold ${state.className}`}>{state.label}</span>
                  </td>
                  <td className="px-4 py-3 text-slate-700">
                    {formatInterval(job.intervalSeconds)}
                    {job.maxItemAgeHours != null ? <div className="text-xs text-slate-500">ignores items older than {job.maxItemAgeHours} h</div> : null}
                  </td>
                  <td className="px-4 py-3 text-slate-700">
                    {job.backlog ? (
                      <>
                        <div>{job.backlog.wouldProcess}</div>
                        {job.backlog.heldBack > 0 ? <div className="text-xs text-amber-800">{job.backlog.heldBack} older, held back</div> : null}
                        {job.backlog.oldestWaitingAt ? <div className="text-xs text-slate-500">oldest {formatWhen(job.backlog.oldestWaitingAt)}</div> : null}
                      </>
                    ) : job.backlogError ? (
                      "Unavailable"
                    ) : (
                      "No preview"
                    )}
                  </td>
                  <td className="px-4 py-3 text-slate-700">{formatWhen(job.lastSuccessAt)}</td>
                  <td className="px-4 py-3 text-slate-700">
                    {last ? (
                      <>
                        <div>
                          {last.status.toLowerCase().replace(/_/g, " ")} · {last.trigger.toLowerCase()}
                        </div>
                        <div className="text-xs text-slate-500">
                          {formatWhen(last.startedAt)}
                          {last.durationMs != null ? ` · ${(last.durationMs / 1000).toFixed(1)} s` : ""}
                        </div>
                        {last.summary ? <code className="block max-w-xs truncate text-xs text-slate-500">{JSON.stringify(last.summary)}</code> : null}
                        {last.error ? <div className="max-w-xs text-xs text-red-800">{last.error}</div> : null}
                      </>
                    ) : (
                      "No run recorded"
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex flex-col gap-2">
                      <button type="button" disabled={busy} onClick={() => toggleEnabled(job)} className="rounded-md border border-slate-300 px-3 py-1 text-left font-medium text-slate-800 disabled:opacity-50">
                        {job.enabled ? "Turn off" : "Turn on"}
                      </button>
                      <button type="button" disabled={busy || job.paused || job.running} onClick={() => runNow(job)} className="rounded-md border border-slate-300 px-3 py-1 text-left font-medium text-slate-800 disabled:opacity-50">
                        {busy ? "Working…" : "Run once now"}
                      </button>
                      <button type="button" disabled={busy} onClick={() => togglePaused(job)} className="rounded-md border border-slate-300 px-3 py-1 text-left font-medium text-slate-800 disabled:opacity-50">
                        {job.paused ? "Resume" : "Pause all runs"}
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
