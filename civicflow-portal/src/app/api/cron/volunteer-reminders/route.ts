import { withApiErrorHandling } from "@/lib/api-route";
import { validateCronSecret } from "@/lib/cron-auth";
import { requireRateLimit } from "@/lib/rate-limit";
import { runJobForEndpoint } from "@/lib/scheduler";
import type { sendVolunteerRemindersAllOrganizations } from "@/lib/labs/pta/volunteer-reminders";

type JobResult = Awaited<ReturnType<typeof sendVolunteerRemindersAllOrganizations>>;

/**
 * PTA-G — pre-shift volunteer reminder sweep across every PTA organization.
 * Same CRON_SECRET bearer-auth pattern as the other /api/cron routes;
 * reminderSentAt dedup makes repeated invocations safe.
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
    runJobForEndpoint<JobResult>("volunteer-reminders", (result) => Response.json({ ok: true, ...result }))
  );
}
