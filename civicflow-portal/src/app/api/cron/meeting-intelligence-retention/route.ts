import { withApiErrorHandling } from "@/lib/api-route";
import { runJobForEndpoint } from "@/lib/scheduler";
import type { runMeetingIntelligenceRetentionCleanup } from "@/lib/labs/meeting-intelligence/retention";

type JobResult = Awaited<ReturnType<typeof runMeetingIntelligenceRetentionCleanup>>;
import { validateCronSecret } from "@/lib/cron-auth";
import { requireRateLimit } from "@/lib/rate-limit";

/** Deletes source recordings past their retention window — never transcripts or minutes. See retention.ts. */
export async function POST(request: Request) {
  const limited = await requireRateLimit({ scope: "api:cron", request, limit: 10, windowMs: 60_000 });
  if (limited) return limited;

  if (!validateCronSecret(request)) {
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  // Runs through the scheduler: database lease (never overlaps another
  // run of this job), persistent run record, timeout and failure report.
  return withApiErrorHandling(async () =>
    runJobForEndpoint<JobResult>("meeting-intelligence-retention", (result) => Response.json({ ok: true, ...result }))
  );
}
