import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  nextRunAfterFailure,
  runJob,
  sanitizeSummary,
  type JobCompletion,
  type JobRow,
  type RunStatus,
  type SchedulerStore,
} from "../runner";

interface FakeRun {
  id: string;
  jobKey: string;
  trigger: string;
  attempt: number;
  instanceId: string;
  status: RunStatus;
  summary?: unknown;
  error?: string | null;
}

/** In-memory store with the same conditional-update semantics as the Prisma one. */
function fakeStore(initial: Partial<JobRow> = {}) {
  const job: JobRow & { leaseOwner: string | null; lastStatus?: string; lastError?: string | null; lastSuccessAt?: Date } = {
    key: "job",
    enabled: true,
    paused: false,
    intervalSeconds: 600,
    timeoutSeconds: 60,
    maxAttempts: 3,
    maxItemAgeHours: 24,
    nextRunAt: null,
    leaseExpiresAt: null,
    consecutiveFailures: 0,
    leaseOwner: null,
    ...initial,
  };
  const runs: FakeRun[] = [];
  const store: SchedulerStore = {
    async getJob(key) {
      return key === job.key ? { ...job } : null;
    },
    async acquireLease(_key, owner, now, expiresAt) {
      if (job.paused) return false;
      if (job.leaseExpiresAt && job.leaseExpiresAt.getTime() >= now.getTime()) return false;
      job.leaseOwner = owner;
      job.leaseExpiresAt = expiresAt;
      return true;
    },
    async renewLease(_key, owner, expiresAt) {
      if (job.leaseOwner !== owner) return false;
      job.leaseExpiresAt = expiresAt;
      return true;
    },
    async releaseLease(_key, owner) {
      if (job.leaseOwner === owner) {
        job.leaseOwner = null;
        job.leaseExpiresAt = null;
      }
    },
    async abandonStaleRuns() {
      let count = 0;
      for (const run of runs) {
        if (run.status === "RUNNING") {
          run.status = "ABANDONED";
          count += 1;
        }
      }
      return count;
    },
    async createRun(input) {
      const id = `run-${runs.length + 1}`;
      runs.push({ id, ...input, status: "RUNNING" });
      return id;
    },
    async finishRun(runId, data) {
      const run = runs.find((item) => item.id === runId)!;
      run.status = data.status;
      run.summary = data.summary;
      run.error = data.error;
    },
    async completeJob(_key, owner, data: JobCompletion) {
      if (job.leaseOwner !== owner) return;
      job.lastStatus = data.status;
      job.lastError = data.error;
      job.nextRunAt = data.nextRunAt;
      job.consecutiveFailures = data.consecutiveFailures;
      if (data.succeeded) job.lastSuccessAt = data.finishedAt;
    },
  };
  return { store, job, runs };
}

const T0 = new Date("2026-12-05T12:00:00Z");

describe("runJob", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("records a successful run, releases the lease and schedules the next interval", async () => {
    const { store, job, runs } = fakeStore();
    const outcome = await runJob({ store, key: "job", trigger: "TIMER", instanceId: "a", handler: async () => ({ processed: 3 }) });

    expect(outcome).toMatchObject({ status: "SUCCEEDED", summary: { processed: 3 } });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "SUCCEEDED", trigger: "TIMER", attempt: 1 });
    expect(job.leaseExpiresAt).toBeNull();
    expect(job.consecutiveFailures).toBe(0);
    expect(job.nextRunAt?.toISOString()).toBe("2026-12-05T12:10:00.000Z");
  });

  it("passes the job's age limit to the handler", async () => {
    const { store } = fakeStore({ maxItemAgeHours: 24 });
    const handler = vi.fn().mockResolvedValue({});
    await runJob({ store, key: "job", trigger: "ENDPOINT", instanceId: "a", handler });
    expect(handler).toHaveBeenCalledWith({ maxItemAgeHours: 24, trigger: "ENDPOINT" });
  });

  it("the timer never runs a job that is switched off, and nothing is recorded", async () => {
    const { store, runs } = fakeStore({ enabled: false });
    const handler = vi.fn();
    const outcome = await runJob({ store, key: "job", trigger: "TIMER", instanceId: "a", handler });
    expect(outcome).toEqual({ status: "SKIPPED", reason: "disabled" });
    expect(handler).not.toHaveBeenCalled();
    expect(runs).toHaveLength(0);
  });

  it("the timer does not run a job before it is due", async () => {
    const { store } = fakeStore({ nextRunAt: new Date(T0.getTime() + 60_000) });
    const handler = vi.fn();
    expect(await runJob({ store, key: "job", trigger: "TIMER", instanceId: "a", handler })).toEqual({
      status: "SKIPPED",
      reason: "not_due",
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("an authenticated endpoint call runs a job that is off for the timer, but never a paused one", async () => {
    const off = fakeStore({ enabled: false });
    expect((await runJob({ store: off.store, key: "job", trigger: "ENDPOINT", instanceId: "a", handler: async () => 1 })).status).toBe("SUCCEEDED");

    const paused = fakeStore({ paused: true });
    const handler = vi.fn();
    for (const trigger of ["TIMER", "ENDPOINT", "MANUAL"] as const) {
      expect(await runJob({ store: paused.store, key: "job", trigger, instanceId: "a", handler })).toEqual({ status: "SKIPPED", reason: "paused" });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it("two simultaneous runs of the same job: exactly one executes", async () => {
    const { store, runs } = fakeStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const handler = vi.fn(async () => {
      await gate;
      return { processed: 1 };
    });

    const first = runJob({ store, key: "job", trigger: "TIMER", instanceId: "a", handler });
    await vi.advanceTimersByTimeAsync(10);
    const second = await runJob({ store, key: "job", trigger: "ENDPOINT", instanceId: "b", handler });
    expect(second).toEqual({ status: "SKIPPED", reason: "already_running" });

    release();
    expect((await first).status).toBe("SUCCEEDED");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(runs).toHaveLength(1);
  });

  it("recovers a job whose instance died: the lease expires and the stale run is marked abandoned", async () => {
    const { store, job, runs } = fakeStore();
    // Instance "dead" took the lease and vanished.
    await store.acquireLease("job", "dead", T0, new Date(T0.getTime() + 90_000));
    await store.createRun({ jobKey: "job", trigger: "TIMER", attempt: 1, instanceId: "dead", startedAt: T0 });

    expect(await runJob({ store, key: "job", trigger: "TIMER", instanceId: "b", handler: async () => 1 })).toEqual({
      status: "SKIPPED",
      reason: "already_running",
    });

    vi.setSystemTime(new Date(T0.getTime() + 91_000));
    const outcome = await runJob({ store, key: "job", trigger: "TIMER", instanceId: "b", handler: async () => ({ processed: 2 }) });
    expect(outcome.status).toBe("SUCCEEDED");
    expect(runs.map((run) => run.status)).toEqual(["ABANDONED", "SUCCEEDED"]);
    expect(job.leaseExpiresAt).toBeNull();
  });

  it("a failure is recorded and retried with back-off, bounded by maxAttempts", async () => {
    const { store, job, runs } = fakeStore();
    const failures: Array<{ exhausted: boolean; consecutiveFailures: number }> = [];
    const run = () =>
      runJob({
        store,
        key: "job",
        trigger: "TIMER",
        instanceId: "a",
        handler: async () => {
          throw new Error("mail provider unavailable");
        },
        onFailure: (info) => failures.push({ exhausted: info.exhausted, consecutiveFailures: info.consecutiveFailures }),
      });

    const first = await run();
    expect(first).toMatchObject({ status: "FAILED", error: "Error: mail provider unavailable" });
    expect(job.nextRunAt!.getTime() - T0.getTime()).toBe(30_000);
    expect(job.leaseExpiresAt).toBeNull();

    vi.setSystemTime(job.nextRunAt!);
    await run();
    expect(job.nextRunAt!.getTime() - Date.now()).toBe(60_000);

    vi.setSystemTime(job.nextRunAt!);
    await run();
    // Third consecutive failure: attempts exhausted, wait a full interval.
    expect(job.nextRunAt!.getTime() - Date.now()).toBe(600_000);
    expect(failures).toEqual([
      { exhausted: false, consecutiveFailures: 1 },
      { exhausted: false, consecutiveFailures: 2 },
      { exhausted: true, consecutiveFailures: 3 },
    ]);
    expect(runs.map((item) => [item.status, item.attempt])).toEqual([
      ["FAILED", 1],
      ["FAILED", 2],
      ["FAILED", 3],
    ]);
  });

  it("a success after failures resets the failure count", async () => {
    const { store, job } = fakeStore({ consecutiveFailures: 2 });
    await runJob({ store, key: "job", trigger: "TIMER", instanceId: "a", handler: async () => ({}) });
    expect(job.consecutiveFailures).toBe(0);
  });

  it("times out, reports it, and keeps the lease until the handler really ends", async () => {
    const { store, job, runs } = fakeStore({ timeoutSeconds: 60 });
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => (finish = resolve));
    const onFailure = vi.fn();

    const pending = runJob({ store, key: "job", trigger: "TIMER", instanceId: "a", handler: () => slow, onFailure });
    await vi.advanceTimersByTimeAsync(60_000);
    const outcome = await pending;

    expect(outcome.status).toBe("TIMED_OUT");
    expect(runs[0].status).toBe("TIMED_OUT");
    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ status: "TIMED_OUT" }));
    // Still leased: a second run must not overlap the handler that is still going.
    expect(job.leaseExpiresAt).not.toBeNull();
    expect(await runJob({ store, key: "job", trigger: "ENDPOINT", instanceId: "b", handler: async () => 1 })).toEqual({
      status: "SKIPPED",
      reason: "already_running",
    });

    finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(job.leaseExpiresAt).toBeNull();
  });

  it("a hung handler cannot hold the lease forever", async () => {
    const { store, job } = fakeStore({ timeoutSeconds: 60 });
    const pending = runJob({ store, key: "job", trigger: "TIMER", instanceId: "a", handler: () => new Promise(() => undefined) });
    await vi.advanceTimersByTimeAsync(60_000);
    await pending;
    // Heartbeat stops at four timeouts; after that the lease runs out.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(job.leaseExpiresAt!.getTime()).toBeLessThanOrEqual(T0.getTime() + 4 * 60_000);
    const outcome = await runJob({ store, key: "job", trigger: "TIMER", instanceId: "b", handler: async () => ({}) });
    expect(outcome.status).toBe("SUCCEEDED");
  });

  it("a job that was down for a long time runs once, not once per missed interval", async () => {
    const { store, job } = fakeStore({ nextRunAt: new Date(T0.getTime() - 24 * 60 * 60 * 1000) });
    const handler = vi.fn().mockResolvedValue({});
    await runJob({ store, key: "job", trigger: "TIMER", instanceId: "a", handler });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(job.nextRunAt!.getTime()).toBe(T0.getTime() + 600_000);
    expect(await runJob({ store, key: "job", trigger: "TIMER", instanceId: "a", handler })).toEqual({ status: "SKIPPED", reason: "not_due" });
  });

  it("reports an unknown job without touching anything", async () => {
    const { store } = fakeStore();
    expect(await runJob({ store, key: "nope", trigger: "MANUAL", instanceId: "a", handler: async () => 1 })).toEqual({
      status: "SKIPPED",
      reason: "unknown_job",
    });
  });
});

describe("sanitizeSummary", () => {
  it("keeps counts and drops every string, so no member data reaches the run history", () => {
    expect(
      sanitizeSummary({
        processed: 4,
        ok: true,
        email: "member@example.org",
        analysis: { analyzed: 2, fileName: "members.csv" },
        ids: ["a", "b", "c"],
      })
    ).toEqual({ processed: 4, ok: true, analysis: { analyzed: 2 }, ids: { count: 3 } });
  });
});

describe("nextRunAfterFailure", () => {
  it("never waits longer than the job's own interval", () => {
    const job = { intervalSeconds: 45, maxAttempts: 5 };
    const now = new Date(0);
    expect(nextRunAfterFailure(job, 1, now).nextRunAt.getTime()).toBe(30_000);
    expect(nextRunAfterFailure(job, 2, now).nextRunAt.getTime()).toBe(45_000);
    expect(nextRunAfterFailure(job, 5, now)).toEqual({ nextRunAt: new Date(45_000), exhausted: true });
  });
});
