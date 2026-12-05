import { withApiErrorHandling } from "@/lib/api-route";
import { requireSuperAdmin } from "@/lib/auth-guards";
import { createAuditEvent } from "@/lib/audit";
import { runScheduledJob } from "@/lib/scheduler";
import { getSchedulerStatus, SchedulerSettingsError, updateJobSettings } from "@/lib/scheduler/admin";
import { getJobDefinition } from "@/lib/scheduler/registry";
import { parseJsonBody, z } from "@/lib/validation";

// A manual run can take as long as the job's own timeout.
export const maxDuration = 900;

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("update"),
    key: z.string().min(1),
    enabled: z.boolean().optional(),
    paused: z.boolean().optional(),
    intervalSeconds: z.number().int().optional(),
    timeoutSeconds: z.number().int().optional(),
    maxAttempts: z.number().int().optional(),
    maxItemAgeHours: z.number().int().optional(),
  }),
  z.object({
    action: z.literal("run"),
    key: z.string().min(1),
    // The administrator must have seen the backlog figure they are about to act on.
    acknowledgedBacklog: z.number().int().min(0),
  }),
]);

/** GET: scheduler status for every job — configuration, last runs, backlog. Platform super-administrators only. */
export async function GET() {
  return withApiErrorHandling(async () => {
    await requireSuperAdmin("throw");
    return Response.json({ ok: true, ...(await getSchedulerStatus()) });
  });
}

/** POST: change one job's settings, or run one job once now. Platform super-administrators only; every call is audited. */
export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const { session } = await requireSuperAdmin("throw");
    const body = await parseJsonBody(request, bodySchema);
    const actor = { userId: session.userId, email: session.userEmail };

    if (!getJobDefinition(body.key)) {
      return Response.json({ ok: false, error: "Unknown job." }, { status: 404 });
    }

    if (body.action === "update") {
      const { action: _action, key, ...change } = body;
      void _action;
      try {
        await updateJobSettings(key, change, actor);
      } catch (error) {
        if (error instanceof SchedulerSettingsError) {
          return Response.json({ ok: false, error: error.message }, { status: 400 });
        }
        throw error;
      }
      return Response.json({ ok: true });
    }

    // Manual run. Refuse if the backlog grew since the administrator looked.
    const status = await getSchedulerStatus();
    const job = status.jobs.find((item) => item.key === body.key);
    const current = job?.backlog?.wouldProcess ?? 0;
    if (current > body.acknowledgedBacklog) {
      return Response.json(
        { ok: false, error: `This job would now act on ${current} item(s), more than the ${body.acknowledgedBacklog} shown. Reload and review before running it.` },
        { status: 409 }
      );
    }
    await createAuditEvent({
      organizationId: null,
      actorUserId: actor.userId,
      actorEmail: actor.email ?? null,
      action: "update",
      entityType: "scheduled_job",
      entityId: body.key,
      metadata: { manualRun: true, acknowledgedBacklog: body.acknowledgedBacklog },
    });
    const outcome = await runScheduledJob(body.key, "MANUAL");
    if (outcome.status === "SUCCEEDED") return Response.json({ ok: true, status: outcome.status, summary: outcome.summary });
    if (outcome.status === "SKIPPED") return Response.json({ ok: true, status: outcome.status, reason: outcome.reason });
    return Response.json({ ok: false, status: outcome.status, error: "The job failed. The error is recorded in its run history." }, { status: 500 });
  });
}
