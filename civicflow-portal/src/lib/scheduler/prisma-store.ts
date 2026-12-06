import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { JobRow, SchedulerStore } from "./runner";

const JOB_SELECT = {
  key: true,
  enabled: true,
  paused: true,
  intervalSeconds: true,
  timeoutSeconds: true,
  maxAttempts: true,
  maxItemAgeHours: true,
  nextRunAt: true,
  leaseExpiresAt: true,
  consecutiveFailures: true,
} as const;

export const prismaSchedulerStore: SchedulerStore = {
  async getJob(key): Promise<JobRow | null> {
    return prisma.scheduledJob.findUnique({ where: { key }, select: JOB_SELECT });
  },

  async acquireLease(key, owner, now, expiresAt) {
    // A single conditional UPDATE is the whole overlap guard: of any number
    // of concurrent callers exactly one matches the WHERE clause.
    const result = await prisma.scheduledJob.updateMany({
      where: { key, paused: false, OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }] },
      data: { leaseOwner: owner, leaseExpiresAt: expiresAt, lastStartedAt: now, lastStatus: "RUNNING" },
    });
    return result.count === 1;
  },

  async renewLease(key, owner, expiresAt) {
    const result = await prisma.scheduledJob.updateMany({
      where: { key, leaseOwner: owner, leaseExpiresAt: { not: null } },
      data: { leaseExpiresAt: expiresAt },
    });
    return result.count === 1;
  },

  async releaseLease(key, owner) {
    await prisma.scheduledJob.updateMany({
      where: { key, leaseOwner: owner },
      data: { leaseOwner: null, leaseExpiresAt: null },
    });
  },

  async abandonStaleRuns(key, now) {
    const result = await prisma.scheduledJobRun.updateMany({
      where: { jobKey: key, status: "RUNNING" },
      data: { status: "ABANDONED", finishedAt: now, error: "The instance running this job stopped before it finished." },
    });
    return result.count;
  },

  async createRun(input) {
    const run = await prisma.scheduledJobRun.create({
      data: { ...input, status: "RUNNING" },
      select: { id: true },
    });
    return run.id;
  },

  async finishRun(runId, data) {
    await prisma.scheduledJobRun.update({
      where: { id: runId },
      data: {
        status: data.status,
        finishedAt: data.finishedAt,
        durationMs: data.durationMs,
        summary: data.summary == null ? Prisma.JsonNull : (data.summary as Prisma.InputJsonValue),
        error: data.error,
      },
    });
  },

  async completeJob(key, owner, data) {
    await prisma.scheduledJob.updateMany({
      where: { key, leaseOwner: owner },
      data: {
        lastStatus: data.status,
        lastFinishedAt: data.finishedAt,
        lastError: data.error,
        nextRunAt: data.nextRunAt,
        consecutiveFailures: data.consecutiveFailures,
        ...(data.succeeded ? { lastSuccessAt: data.finishedAt } : {}),
      },
    });
  },
};
