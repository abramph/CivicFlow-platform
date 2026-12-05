import "server-only";

/**
 * In-process scheduler timer. Started once per server process from
 * src/instrumentation.ts, and only when SCHEDULER_TIMER_ENABLED is "true" —
 * without that setting this module does nothing, so deploying the scheduler
 * changes no behaviour. Even with it, a job runs only if its own `enabled`
 * switch is on (all are off until individually qualified).
 *
 * Every tick asks the database which enabled jobs are due and runs them one
 * after another through the lease. Because "due" is read from the database,
 * nothing is lost on a restart or deployment: a run missed while the process
 * was down is simply due at the first tick of the new process, once.
 */

const TICK_MS = 30_000;
const FIRST_TICK_DELAY_MS = 20_000;
const PRUNE_EVERY_MS = 6 * 60 * 60 * 1000;

const globalState = globalThis as typeof globalThis & {
  __unestraSchedulerTimer?: { started: boolean; ticking: boolean; lastPrune: number };
};

export function schedulerTimerEnabled(): boolean {
  return process.env.SCHEDULER_TIMER_ENABLED === "true";
}

export async function schedulerTick(): Promise<void> {
  const state = (globalState.__unestraSchedulerTimer ??= { started: false, ticking: false, lastPrune: 0 });
  if (state.ticking) return; // the previous tick is still running jobs
  state.ticking = true;
  try {
    const { ensureJobRows, listDueJobKeys, runScheduledJob, pruneRunHistory } = await import("./index");
    await ensureJobRows();
    const now = new Date();
    for (const key of await listDueJobKeys(now)) {
      try {
        await runScheduledJob(key, "TIMER");
      } catch (error) {
        // One job must never stop the others or the timer.
        console.error(
          JSON.stringify({
            event: "scheduled_job_runner_error",
            job: key,
            error: error instanceof Error ? error.message : String(error),
          })
        );
      }
    }
    if (now.getTime() - state.lastPrune > PRUNE_EVERY_MS) {
      state.lastPrune = now.getTime();
      await pruneRunHistory(now).catch(() => undefined);
    }
  } catch (error) {
    console.error(
      JSON.stringify({ event: "scheduler_tick_failed", error: error instanceof Error ? error.message : String(error) })
    );
  } finally {
    state.ticking = false;
  }
}

export function startSchedulerTimer(): boolean {
  if (!schedulerTimerEnabled()) return false;
  const state = (globalState.__unestraSchedulerTimer ??= { started: false, ticking: false, lastPrune: 0 });
  if (state.started) return false;
  state.started = true;
  const first = setTimeout(() => void schedulerTick(), FIRST_TICK_DELAY_MS);
  const interval = setInterval(() => void schedulerTick(), TICK_MS);
  first.unref?.();
  interval.unref?.();
  console.log(JSON.stringify({ event: "scheduler_timer_started", tickSeconds: TICK_MS / 1000 }));
  return true;
}
