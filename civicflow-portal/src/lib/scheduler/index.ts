import "server-only";
import os from "os";
import crypto from "crypto";
import * as Sentry from "@sentry/nextjs";
import { prisma } from "@/lib/prisma";
import { JOB_DEFINITIONS, getJobDefinition } from "./registry";
import { prismaSchedulerStore } from "./prisma-store";
import { runJob, type JobTrigger, type RunOutcome } from "./runner";

/** Identifies this process in leases and run records. Not a secret. */
export const INSTANCE_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString("hex")}`;

let rowsEnsured: Promise<void> | null = null;

/**
 * Creates the configuration row of any job that does not have one yet, with
 * the registry defaults and `enabled = false`. Existing rows are never
 * changed, so an administrator's settings survive every deployment.
 */
export function ensureJobRows(): Promise<void> {
  rowsEnsured ??= prisma.scheduledJob
    .createMany({
      data: JOB_DEFINITIONS.map((job) => ({
        key: job.key,
        enabled: false,
        paused: false,
        intervalSeconds: job.intervalSeconds,
        timeoutSeconds: job.timeoutSeconds,
        maxAttempts: job.maxAttempts,
        maxItemAgeHours: job.maxItemAgeHours,
      })),
      skipDuplicates: true,
    })
    .then(() => undefined)
    .catch((error) => {
      rowsEnsured = null;
      throw error;
    });
  return rowsEnsured;
}

function reportFailure(info: { key: string; status: string; error: string; exhausted: boolean; consecutiveFailures: number }) {
  // Structured, and free of job data: key, outcome, counts and the error text.
  console.error(
    JSON.stringify({
      event: "scheduled_job_failed",
      job: info.key,
      status: info.status,
      consecutiveFailures: info.consecutiveFailures,
      retriesExhausted: info.exhausted,
      error: info.error,
    })
  );
  if (info.exhausted) {
    Sentry.captureMessage(`Scheduled job "${info.key}" failed ${info.consecutiveFailures} times in a row`, {
      level: "error",
      tags: { scheduledJob: info.key, status: info.status },
    });
  }
}

/** Runs one job through the lease, history, timeout and retry machinery. */
export async function runScheduledJob(key: string, trigger: JobTrigger): Promise<RunOutcome> {
  const definition = getJobDefinition(key);
  if (!definition) return { status: "SKIPPED", reason: "unknown_job" };
  await ensureJobRows();
  const outcome = await runJob({
    store: prismaSchedulerStore,
    key,
    handler: definition.handler,
    trigger,
    instanceId: INSTANCE_ID,
    onFailure: reportFailure,
  });
  if (outcome.status !== "SKIPPED") {
    console.log(JSON.stringify({ event: "scheduled_job_run", job: key, trigger, status: outcome.status }));
  }
  return outcome;
}

/**
 * For the authenticated /api/cron/* routes. Keeps each route's existing
 * response for a completed run, answers 200 with `skipped` when the job is
 * paused or already running, and re-throws a failure so the route's normal
 * error handling (reference id, error reporting) still applies.
 */
export async function runJobForEndpoint<T>(key: string, respond: (result: T) => Response): Promise<Response> {
  const outcome = await runScheduledJob(key, "ENDPOINT");
  if (outcome.status === "SUCCEEDED") return respond(outcome.result as T);
  if (outcome.status === "SKIPPED") return Response.json({ ok: true, skipped: outcome.reason });
  throw outcome.cause instanceof Error ? outcome.cause : new Error(outcome.error);
}

/** Enabled, unpaused jobs that are due and not leased — what a timer tick should run. */
export async function listDueJobKeys(now: Date): Promise<string[]> {
  const rows = await prisma.scheduledJob.findMany({
    where: {
      enabled: true,
      paused: false,
      AND: [
        { OR: [{ nextRunAt: null }, { nextRunAt: { lte: now } }] },
        { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }] },
      ],
    },
    orderBy: { nextRunAt: "asc" },
    select: { key: true },
  });
  return rows.map((row) => row.key).filter((key) => getJobDefinition(key));
}

/** Run history older than this is deleted by the timer; job configuration is never deleted. */
export const RUN_HISTORY_RETENTION_DAYS = 30;

export async function pruneRunHistory(now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - RUN_HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const result = await prisma.scheduledJobRun.deleteMany({ where: { startedAt: { lt: cutoff } } });
  return result.count;
}
