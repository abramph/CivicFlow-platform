import "server-only";
import { prisma } from "@/lib/prisma";
import { createAuditEvent } from "@/lib/audit";
import { ensureJobRows } from "./index";
import { JOB_DEFINITIONS, getJobDefinition } from "./registry";
import { schedulerTimerEnabled } from "./timer";

/**
 * What a job would act on if it ran now — counts and the oldest age only.
 * `wouldProcess` is inside the job's age limit; `heldBack` is older than the
 * limit and will NOT be picked up automatically. This is how an operator
 * sizes a backlog before switching a job on.
 */
export interface JobBacklog {
  wouldProcess: number;
  heldBack: number;
  oldestWaitingAt: string | null;
  note: string;
}

const HOUR_MS = 60 * 60 * 1000;

async function backlogFor(key: string, maxItemAgeHours: number | null, now: Date): Promise<JobBacklog | null> {
  const cutoff = maxItemAgeHours != null ? new Date(now.getTime() - maxItemAgeHours * HOUR_MS) : null;
  switch (key) {
    case "reminders": {
      const [fresh, stale, oldest] = await Promise.all([
        prisma.emailReminderLog.count({ where: { status: "QUEUED", ...(cutoff ? { createdAt: { gte: cutoff } } : {}) } }),
        cutoff ? prisma.emailReminderLog.count({ where: { status: "QUEUED", createdAt: { lt: cutoff } } }) : 0,
        prisma.emailReminderLog.findFirst({ where: { status: "QUEUED" }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
      ]);
      return {
        wouldProcess: fresh,
        heldBack: stale,
        oldestWaitingAt: oldest?.createdAt.toISOString() ?? null,
        note: "Queued e-mail reminders and receipts.",
      };
    }
    case "campaigns": {
      const [freshReady, staleReady, freshSending, staleSending, oldest] = await Promise.all([
        prisma.communicationCampaign.count({
          where: { status: "READY", scheduledFor: { lte: now, ...(cutoff ? { gte: cutoff } : {}) } },
        }),
        cutoff ? prisma.communicationCampaign.count({ where: { status: "READY", scheduledFor: { lt: cutoff } } }) : 0,
        prisma.communicationCampaign.count({
          where: {
            status: "SENDING",
            recipients: { some: { deliveryStatus: "PENDING" } },
            ...(cutoff ? { updatedAt: { gte: cutoff } } : {}),
          },
        }),
        cutoff
          ? prisma.communicationCampaign.count({
              where: { status: "SENDING", recipients: { some: { deliveryStatus: "PENDING" } }, updatedAt: { lt: cutoff } },
            })
          : 0,
        prisma.communicationCampaign.findFirst({
          where: { status: "READY", scheduledFor: { lte: now } },
          orderBy: { scheduledFor: "asc" },
          select: { scheduledFor: true },
        }),
      ]);
      return {
        wouldProcess: freshReady + freshSending,
        heldBack: staleReady + staleSending,
        oldestWaitingAt: oldest?.scheduledFor?.toISOString() ?? null,
        note: "Campaigns due to start or to continue (campaigns, not recipients).",
      };
    }
    case "imports": {
      const [waiting, oldest] = await Promise.all([
        prisma.importBatch.count({ where: { status: { in: ["UPLOADED", "IMPORTING"] } } }),
        prisma.importBatch.findFirst({
          where: { status: { in: ["UPLOADED", "IMPORTING"] } },
          orderBy: { createdAt: "asc" },
          select: { createdAt: true },
        }),
      ]);
      return {
        wouldProcess: waiting,
        heldBack: 0,
        oldestWaitingAt: oldest?.createdAt.toISOString() ?? null,
        note: "Import batches waiting to be analysed or continued. No age limit applies.",
      };
    }
    case "union-case-deadline-reminders": {
      const windowEnd = new Date(now.getTime() + 3 * 24 * HOUR_MS);
      const open = { completedAt: null, case: { status: { notIn: ["CLOSED", "WITHDRAWN"] as never } } };
      const [fresh, stale] = await Promise.all([
        prisma.unionCaseDeadline.count({ where: { ...open, dueAt: { lte: windowEnd, ...(cutoff ? { gte: cutoff } : {}) } } }),
        cutoff ? prisma.unionCaseDeadline.count({ where: { ...open, dueAt: { lt: cutoff } } }) : 0,
      ]);
      return {
        wouldProcess: fresh,
        heldBack: stale,
        oldestWaitingAt: null,
        note: "Open deadlines in the reminder window (deadlines, not recipients; one reminder per deadline per day).",
      };
    }
    default:
      return null;
  }
}

export async function getSchedulerStatus() {
  await ensureJobRows();
  const now = new Date();
  const rows = await prisma.scheduledJob.findMany({
    include: { runs: { orderBy: { startedAt: "desc" }, take: 5 } },
  });
  const byKey = new Map(rows.map((row) => [row.key, row]));

  const jobs = await Promise.all(
    JOB_DEFINITIONS.map(async (definition) => {
      const row = byKey.get(definition.key);
      let backlog: JobBacklog | null = null;
      let backlogError = false;
      try {
        backlog = await backlogFor(definition.key, row?.maxItemAgeHours ?? definition.maxItemAgeHours, now);
      } catch {
        backlogError = true;
      }
      const overdue =
        !!row?.enabled && !row.paused && !!row.nextRunAt && now.getTime() - row.nextRunAt.getTime() > 3 * row.intervalSeconds * 1000;
      return {
        key: definition.key,
        title: definition.title,
        purpose: definition.purpose,
        communicates: definition.communicates,
        caution: definition.caution,
        enabled: row?.enabled ?? false,
        paused: row?.paused ?? false,
        intervalSeconds: row?.intervalSeconds ?? definition.intervalSeconds,
        timeoutSeconds: row?.timeoutSeconds ?? definition.timeoutSeconds,
        maxAttempts: row?.maxAttempts ?? definition.maxAttempts,
        maxItemAgeHours: row?.maxItemAgeHours ?? null,
        running: !!row?.leaseExpiresAt && row.leaseExpiresAt.getTime() > now.getTime(),
        nextRunAt: row?.nextRunAt?.toISOString() ?? null,
        lastStartedAt: row?.lastStartedAt?.toISOString() ?? null,
        lastSuccessAt: row?.lastSuccessAt?.toISOString() ?? null,
        lastStatus: row?.lastStatus ?? null,
        lastError: row?.lastError ?? null,
        consecutiveFailures: row?.consecutiveFailures ?? 0,
        overdue,
        backlog,
        backlogError,
        recentRuns: (row?.runs ?? []).map((run) => ({
          id: run.id,
          trigger: run.trigger,
          status: run.status,
          startedAt: run.startedAt.toISOString(),
          durationMs: run.durationMs,
          summary: run.summary,
          error: run.error,
        })),
      };
    })
  );

  return { timerEnabled: schedulerTimerEnabled(), generatedAt: now.toISOString(), jobs };
}

export type SchedulerStatus = Awaited<ReturnType<typeof getSchedulerStatus>>;

export class SchedulerSettingsError extends Error {}

const LIMITS = {
  intervalSeconds: { min: 60, max: 7 * 24 * 60 * 60 },
  timeoutSeconds: { min: 30, max: 30 * 60 },
  maxAttempts: { min: 1, max: 10 },
  maxItemAgeHours: { min: 1, max: 30 * 24 },
} as const;

export interface JobSettingsChange {
  enabled?: boolean;
  paused?: boolean;
  intervalSeconds?: number;
  timeoutSeconds?: number;
  maxAttempts?: number;
  maxItemAgeHours?: number;
}

export async function updateJobSettings(
  key: string,
  change: JobSettingsChange,
  actor: { userId: string; email?: string | null }
) {
  const definition = getJobDefinition(key);
  if (!definition) throw new SchedulerSettingsError("Unknown job.");
  await ensureJobRows();

  for (const field of ["intervalSeconds", "timeoutSeconds", "maxAttempts", "maxItemAgeHours"] as const) {
    const value = change[field];
    if (value === undefined) continue;
    const { min, max } = LIMITS[field];
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new SchedulerSettingsError(`${field} must be a whole number from ${min} to ${max}.`);
    }
  }
  if (change.maxItemAgeHours !== undefined && definition.maxItemAgeHours === null) {
    throw new SchedulerSettingsError("This job has no age limit to change.");
  }

  const before = await prisma.scheduledJob.findUnique({ where: { key } });
  const data: Record<string, unknown> = { ...change, updatedByUserId: actor.userId };
  // Switching a job on makes it due at the next tick; it does not replay
  // anything it "missed" while off.
  if (change.enabled === true && !before?.enabled) data.nextRunAt = new Date();
  const after = await prisma.scheduledJob.update({ where: { key }, data });

  await createAuditEvent({
    organizationId: null,
    actorUserId: actor.userId,
    actorEmail: actor.email ?? null,
    action: "update",
    entityType: "scheduled_job",
    entityId: key,
    metadata: { change: { ...change }, enabled: after.enabled, paused: after.paused },
  });
  return after;
}
