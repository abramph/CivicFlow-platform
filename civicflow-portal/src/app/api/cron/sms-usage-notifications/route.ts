import { withApiErrorHandling } from "@/lib/api-route";
import { validateCronSecret } from "@/lib/cron-auth";
import { requireRateLimit } from "@/lib/rate-limit";
import { runJobForEndpoint } from "@/lib/scheduler";
import type { notifyOrgAdminsOfSmsUsageThresholds } from "@/lib/sms-usage-notifications";

type JobResult = Awaited<ReturnType<typeof notifyOrgAdminsOfSmsUsageThresholds>>;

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
    runJobForEndpoint<JobResult>("sms-usage-notifications", (result) => Response.json({ ok: true, notified: result.notified }))
  );
}
