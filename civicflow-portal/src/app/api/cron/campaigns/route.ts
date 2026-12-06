import { withApiErrorHandling } from "@/lib/api-route";
import { runJobForEndpoint } from "@/lib/scheduler";
import type { processScheduledCampaigns } from "@/lib/communication-campaigns";

type JobResult = Awaited<ReturnType<typeof processScheduledCampaigns>>;
import { validateCronSecret } from "@/lib/cron-auth";
import { requireRateLimit } from "@/lib/rate-limit";

/**
 * Fires scheduled communication campaigns (dues reminders, announcements,
 * etc.) whose scheduledFor time has passed. Same CRON_SECRET bearer-auth
 * pattern as cron/reminders.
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
    runJobForEndpoint<JobResult>("campaigns", (result) => Response.json({ ok: true, ...result }))
  );
}
