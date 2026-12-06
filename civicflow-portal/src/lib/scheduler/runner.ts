/**
 * Background job runner. Every execution of a scheduled job — started by the
 * in-process timer, by the authenticated /api/cron/* endpoint or by a
 * platform administrator — goes through runJob(), which provides:
 *
 *  - a database lease, so the same job never runs twice at once (two
 *    instances, a deployment overlap, a timer tick racing an endpoint call);
 *  - a persistent run record (started, finished, outcome, counts, error);
 *  - a timeout, bounded retries with back-off, and failure reporting;
 *  - lease expiry, so a run that died with its instance is detected and the
 *    job recovers on the next tick.
 *
 * It depends only on the SchedulerStore interface, so the behaviour is
 * tested without a database (see __tests__/runner.test.ts).
 */

export type JobTrigger = "TIMER" | "ENDPOINT" | "MANUAL";

export type RunStatus = "RUNNING" | "SUCCEEDED" | "FAILED" | "TIMED_OUT" | "ABANDONED";

export interface JobRow {
  key: string;
  enabled: boolean;
  paused: boolean;
  intervalSeconds: number;
  timeoutSeconds: number;
  maxAttempts: number;
  maxItemAgeHours: number | null;
  nextRunAt: Date | null;
  leaseExpiresAt: Date | null;
  consecutiveFailures: number;
}

export interface JobCompletion {
  status: Exclude<RunStatus, "RUNNING" | "ABANDONED">;
  finishedAt: Date;
  nextRunAt: Date;
  consecutiveFailures: number;
  error: string | null;
  succeeded: boolean;
}

export interface SchedulerStore {
  getJob(key: string): Promise<JobRow | null>;
  /** One conditional update: succeeds only if no unexpired lease exists. */
  acquireLease(key: string, owner: string, now: Date, expiresAt: Date): Promise<boolean>;
  /** Extends the lease only while `owner` still holds it. */
  renewLease(key: string, owner: string, expiresAt: Date): Promise<boolean>;
  /** Clears the lease only if `owner` still holds it. */
  releaseLease(key: string, owner: string): Promise<void>;
  /** Marks runs left RUNNING by a dead instance as ABANDONED; returns how many. */
  abandonStaleRuns(key: string, now: Date): Promise<number>;
  createRun(input: { jobKey: string; trigger: JobTrigger; attempt: number; instanceId: string; startedAt: Date }): Promise<string>;
  finishRun(
    runId: string,
    data: { status: RunStatus; finishedAt: Date; durationMs: number; summary: unknown; error: string | null }
  ): Promise<void>;
  completeJob(key: string, owner: string, data: JobCompletion): Promise<void>;
}

export interface JobContext {
  /** Items older than this must not be picked up; null = the job has no age limit. */
  maxItemAgeHours: number | null;
  trigger: JobTrigger;
}

export type JobHandler = (context: JobContext) => Promise<unknown>;

export type SkipReason = "unknown_job" | "paused" | "disabled" | "not_due" | "already_running";

export type RunOutcome =
  | { status: "SUCCEEDED"; runId: string; result: unknown; summary: unknown }
  | { status: "FAILED" | "TIMED_OUT"; runId: string; error: string; cause: unknown }
  | { status: "SKIPPED"; reason: SkipReason };

export interface RunJobOptions {
  store: SchedulerStore;
  key: string;
  handler: JobHandler;
  trigger: JobTrigger;
  instanceId: string;
  now?: () => Date;
  /** Failure hook (error reporting). Never receives job results. */
  onFailure?: (info: { key: string; status: "FAILED" | "TIMED_OUT"; error: string; exhausted: boolean; consecutiveFailures: number }) => void;
  /** Lease heartbeat interval; overridable for tests. */
  heartbeatMs?: number;
}

const LEASE_GRACE_MS = 30_000;
const MAX_ERROR_LENGTH = 500;
const FIRST_RETRY_DELAY_MS = 30_000;
/** A handler that outlives its timeout keeps its lease at most this many timeouts. */
const MAX_LEASE_TIMEOUTS = 4;

class JobTimeoutError extends Error {
  constructor(seconds: number) {
    super(`Job exceeded its ${seconds}-second timeout`);
    this.name = "JobTimeoutError";
  }
}

/** Counts only: numbers and booleans survive, nested up to three levels. No strings, so no member data can reach the run history. */
export function sanitizeSummary(value: unknown, depth = 0): unknown {
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value === null || value === undefined || depth >= 3) return null;
  if (Array.isArray(value)) return { count: value.length };
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const clean = sanitizeSummary(v, depth + 1);
      if (clean !== null) out[k] = clean;
    }
    return out;
  }
  return null;
}

export function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text;
}

/**
 * When to try again after a failure. Within one cycle of `maxAttempts` the
 * delay doubles from 30 s and never exceeds the job's own interval; once the
 * attempts are used up the job waits for its normal interval.
 */
export function nextRunAfterFailure(job: Pick<JobRow, "intervalSeconds" | "maxAttempts">, failures: number, now: Date) {
  const intervalMs = job.intervalSeconds * 1000;
  const attemptsUsed = failures % Math.max(1, job.maxAttempts);
  const exhausted = attemptsUsed === 0;
  const delay = exhausted ? intervalMs : Math.min(intervalMs, FIRST_RETRY_DELAY_MS * 2 ** (attemptsUsed - 1));
  return { nextRunAt: new Date(now.getTime() + delay), exhausted };
}

export async function runJob(options: RunJobOptions): Promise<RunOutcome> {
  const { store, key, handler, trigger, instanceId } = options;
  const now = options.now ?? (() => new Date());

  const job = await store.getJob(key);
  if (!job) return { status: "SKIPPED", reason: "unknown_job" };
  if (job.paused) return { status: "SKIPPED", reason: "paused" };
  if (trigger === "TIMER") {
    if (!job.enabled) return { status: "SKIPPED", reason: "disabled" };
    if (job.nextRunAt && job.nextRunAt.getTime() > now().getTime()) return { status: "SKIPPED", reason: "not_due" };
  }

  const startedAt = now();
  const timeoutMs = job.timeoutSeconds * 1000;
  const leaseMs = timeoutMs + LEASE_GRACE_MS;
  const acquired = await store.acquireLease(key, instanceId, startedAt, new Date(startedAt.getTime() + leaseMs));
  if (!acquired) return { status: "SKIPPED", reason: "already_running" };

  // The lease was free, so any run still marked RUNNING belongs to an
  // instance that died (or was replaced by a deployment) mid-run.
  await store.abandonStaleRuns(key, startedAt);

  const attempt = (job.consecutiveFailures % Math.max(1, job.maxAttempts)) + 1;
  const runId = await store.createRun({ jobKey: key, trigger, attempt, instanceId, startedAt });

  // Keep the lease while the handler is genuinely still running — including
  // after a timeout, because a timed-out promise cannot be cancelled and
  // must not be overlapped by a second run. Bounded, so a hung handler
  // cannot hold the job forever.
  const leaseDeadline = startedAt.getTime() + timeoutMs * MAX_LEASE_TIMEOUTS;
  const heartbeatMs = options.heartbeatMs ?? Math.max(5_000, Math.floor(leaseMs / 3));
  const heartbeat = setInterval(() => {
    const t = now().getTime();
    if (t >= leaseDeadline) {
      clearInterval(heartbeat);
      return;
    }
    void store.renewLease(key, instanceId, new Date(Math.min(leaseDeadline, t + leaseMs))).catch(() => undefined);
  }, heartbeatMs);
  if (typeof heartbeat === "object" && "unref" in heartbeat) heartbeat.unref();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const handlerPromise = (async () => handler({ maxItemAgeHours: job.maxItemAgeHours, trigger }))();
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new JobTimeoutError(job.timeoutSeconds)), timeoutMs);
    if (typeof timer === "object" && "unref" in timer) timer.unref();
  });

  const releaseWhenSettled = () => {
    clearInterval(heartbeat);
    return store.releaseLease(key, instanceId).catch(() => undefined);
  };

  try {
    const result = await Promise.race([handlerPromise, timeoutPromise]);
    const finishedAt = now();
    const summary = sanitizeSummary(result);
    await store.finishRun(runId, {
      status: "SUCCEEDED",
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      summary,
      error: null,
    });
    await store.completeJob(key, instanceId, {
      status: "SUCCEEDED",
      finishedAt,
      // From the start of this run, but never in the past: a job that was
      // down for a day runs once, not once per missed interval.
      nextRunAt: new Date(Math.max(startedAt.getTime() + job.intervalSeconds * 1000, finishedAt.getTime())),
      consecutiveFailures: 0,
      error: null,
      succeeded: true,
    });
    await releaseWhenSettled();
    return { status: "SUCCEEDED", runId, result, summary };
  } catch (cause) {
    const timedOut = cause instanceof JobTimeoutError;
    const status = timedOut ? "TIMED_OUT" : "FAILED";
    const finishedAt = now();
    const error = describeError(cause);
    const failures = job.consecutiveFailures + 1;
    const { nextRunAt, exhausted } = nextRunAfterFailure(job, failures, finishedAt);
    await store
      .finishRun(runId, { status, finishedAt, durationMs: finishedAt.getTime() - startedAt.getTime(), summary: null, error })
      .catch(() => undefined);
    await store
      .completeJob(key, instanceId, { status, finishedAt, nextRunAt, consecutiveFailures: failures, error, succeeded: false })
      .catch(() => undefined);
    if (timedOut) {
      // Still running: release only when it really ends (or let the bounded
      // lease expire if it never does).
      void handlerPromise.then(releaseWhenSettled, releaseWhenSettled);
    } else {
      await releaseWhenSettled();
    }
    try {
      options.onFailure?.({ key, status, error, exhausted, consecutiveFailures: failures });
    } catch {
      // reporting must never change the outcome
    }
    return { status, runId, error, cause };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
