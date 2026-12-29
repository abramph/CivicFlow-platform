export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { installRequestGuard } = await import("./lib/request-guard");
    installRequestGuard();
    const { reportConnectionLimit } = await import("./lib/database-url");
    reportConnectionLimit();
    await import("../sentry.server.config");
    // Background job timer. Does nothing unless SCHEDULER_TIMER_ENABLED is
    // "true", and then runs only jobs individually switched on in the
    // database (see src/lib/scheduler). A failure here must never stop the
    // server from starting.
    try {
      const { startSchedulerTimer } = await import("./lib/scheduler/timer");
      startSchedulerTimer();
    } catch (error) {
      console.error(
        JSON.stringify({ event: "scheduler_timer_start_failed", error: error instanceof Error ? error.message : String(error) })
      );
    }
  }
  if (process.env.NEXT_RUNTIME === "edge") {
    await import("../sentry.edge.config");
  }
}
