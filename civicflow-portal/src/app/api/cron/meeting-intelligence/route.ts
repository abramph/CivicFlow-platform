import { withApiErrorHandling } from "@/lib/api-route";
import { runJobForEndpoint } from "@/lib/scheduler";
import type { processMeetingIntelligenceQueue } from "@/lib/labs/meeting-intelligence/worker";

type JobResult = Awaited<ReturnType<typeof processMeetingIntelligenceQueue>>;
import { validateCronSecret } from "@/lib/cron-auth";
import { requireRateLimit } from "@/lib/rate-limit";

/**
 * Processes Meeting Intelligence jobs: submits QUEUED jobs to the
 * transcription provider, and polls TRANSCRIBING jobs for completion
 * (generating draft minutes once a transcript is ready). Same
 * CRON_SECRET bearer-auth pattern as cron/campaigns, cron/reminders.
 */
export async function POST(request: Request) {
  const limited = await requireRateLimit({
    scope: "api:cron",
    request,
    limit: 10,
    windowMs: 60_000,
  });
  if (limited) return limited;

  if (!validateCronSecret(request)) {
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  // Runs through the scheduler: database lease (never overlaps another
  // run of this job), persistent run record, timeout and failure report.
  return withApiErrorHandling(async () =>
    runJobForEndpoint<JobResult>("meeting-intelligence", (result) => Response.json({ ok: true, ...result }))
  );
}
