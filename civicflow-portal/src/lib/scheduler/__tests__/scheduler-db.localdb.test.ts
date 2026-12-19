import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * LOCAL, DATABASE-BACKED qualification of the scheduler: real PostgreSQL (a
 * disposable local database with every migration applied), the real Prisma
 * store, the real cron route handlers and the real job functions. Outgoing
 * e-mail is replaced by a recorder, so nothing leaves the machine.
 *
 * Skipped unless LOCAL_DB_QUAL=1 and DATABASE_URL points at localhost.
 */

const url = process.env.DATABASE_URL ?? "";
const enabled = process.env.LOCAL_DB_QUAL === "1" && /@(localhost|127\.0\.0\.1):/.test(url);
process.env.CIVICFLOW_USE_MEMORY_RATE_LIMITER = "1";
process.env.CRON_SECRET = "local-qualification-secret";

const sent = vi.hoisted(() => ({ reminders: [] as string[] }));

vi.mock("@/lib/mail", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    sendReminderEmail: async (input: { to: string }) => {
      sent.reminders.push(input.to);
    },
    sendReceiptEmail: async (input: { to: string }) => {
      sent.reminders.push(input.to);
    },
  };
});

// Billing state is not what this test is about; every organization is allowed.
vi.mock("@/lib/subscription-gate", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return { ...original, resolveOrganizationAccess: async () => ({ allowed: true }) };
});

describe.skipIf(!enabled)("scheduler against a real database", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  let scheduler: typeof import("@/lib/scheduler");
  let runner: typeof import("@/lib/scheduler/runner");
  let store: (typeof import("@/lib/scheduler/prisma-store"))["prismaSchedulerStore"];
  let admin: typeof import("@/lib/scheduler/admin");
  const run = Date.now().toString(36);
  const HOUR = 60 * 60 * 1000;
  let adminUserId = "";

  function cronRequest(path: string) {
    return new Request(`https://portal.test/api/cron/${path}`, {
      method: "POST",
      headers: { authorization: "Bearer local-qualification-secret" },
    });
  }

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    scheduler = await import("@/lib/scheduler");
    runner = await import("@/lib/scheduler/runner");
    ({ prismaSchedulerStore: store } = await import("@/lib/scheduler/prisma-store"));
    admin = await import("@/lib/scheduler/admin");
    await prisma.scheduledJobRun.deleteMany({});
    await prisma.scheduledJob.deleteMany({});
    await prisma.emailReminderLog.deleteMany({ where: { status: "QUEUED" } });
    const adminUser = await prisma.user.create({
      data: { email: `scheduler-admin-${run}@example.org`, displayName: "Scheduler Admin Example", passwordHash: "not-a-real-hash", emailVerified: true },
    });
    adminUserId = adminUser.id;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("creates one configuration row per job, every one switched off", async () => {
    await scheduler.ensureJobRows();
    const rows = await prisma.scheduledJob.findMany();
    // 12 before; the financial release adds the Stripe event recovery, Stripe
    // comparison and billing e-mail jobs, and the volunteer-payment work adds
    // the daily volunteer-payment check. Every one must start switched off.
    expect(rows).toHaveLength(16);
    expect(rows.map((row) => row.key)).toEqual(expect.arrayContaining(["stripe-events", "stripe-drift", "billing-notices", "volunteer-payment-check"]));
    expect(rows.every((row) => row.enabled === false && row.paused === false)).toBe(true);
    expect(await scheduler.listDueJobKeys(new Date())).toEqual([]);
  });

  it("does not overwrite an administrator's settings when rows are ensured again", async () => {
    await prisma.scheduledJob.update({ where: { key: "reports" }, data: { intervalSeconds: 900 } });
    await prisma.scheduledJob.createMany({
      data: [{ key: "reports", intervalSeconds: 300, timeoutSeconds: 240 }],
      skipDuplicates: true,
    });
    expect((await prisma.scheduledJob.findUniqueOrThrow({ where: { key: "reports" } })).intervalSeconds).toBe(900);
  });

  it("of 25 simultaneous attempts on the real lease, exactly one runs the job", async () => {
    let executions = 0;
    const handler = async () => {
      executions += 1;
      await new Promise((resolve) => setTimeout(resolve, 400));
      return { processed: 1 };
    };
    const outcomes = await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        runner.runJob({ store, key: "imports", trigger: "ENDPOINT", instanceId: `instance-${index}`, handler })
      )
    );
    expect(executions).toBe(1);
    expect(outcomes.filter((outcome) => outcome.status === "SUCCEEDED")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "SKIPPED" && outcome.reason === "already_running")).toHaveLength(24);
    expect(await prisma.scheduledJobRun.count({ where: { jobKey: "imports" } })).toBe(1);
    const job = await prisma.scheduledJob.findUniqueOrThrow({ where: { key: "imports" } });
    expect(job.leaseOwner).toBeNull();
    expect(job.lastStatus).toBe("SUCCEEDED");
    expect(job.lastSuccessAt).not.toBeNull();
  });

  it("recovers from an instance that died holding the lease", async () => {
    const past = new Date(Date.now() - 10 * 60 * 1000);
    await prisma.scheduledJob.update({
      where: { key: "sms-queue" },
      data: { leaseOwner: "dead-instance", leaseExpiresAt: new Date(Date.now() - 1000) },
    });
    await prisma.scheduledJobRun.create({
      data: { jobKey: "sms-queue", trigger: "TIMER", status: "RUNNING", instanceId: "dead-instance", startedAt: past },
    });
    const outcome = await runner.runJob({ store, key: "sms-queue", trigger: "MANUAL", instanceId: "live", handler: async () => ({ processed: 0 }) });
    expect(outcome.status).toBe("SUCCEEDED");
    const runs = await prisma.scheduledJobRun.findMany({ where: { jobKey: "sms-queue" }, orderBy: { startedAt: "asc" } });
    expect(runs.map((item) => item.status)).toEqual(["ABANDONED", "SUCCEEDED"]);
  });

  it("an unexpired lease held by another instance blocks the run", async () => {
    await prisma.scheduledJob.update({
      where: { key: "campaigns" },
      data: { leaseOwner: "other-instance", leaseExpiresAt: new Date(Date.now() + 60_000) },
    });
    const handler = vi.fn();
    expect(await runner.runJob({ store, key: "campaigns", trigger: "TIMER", instanceId: "me", handler })).toEqual({
      status: "SKIPPED",
      reason: "disabled",
    });
    expect(await runner.runJob({ store, key: "campaigns", trigger: "ENDPOINT", instanceId: "me", handler })).toEqual({
      status: "SKIPPED",
      reason: "already_running",
    });
    expect(handler).not.toHaveBeenCalled();
    await prisma.scheduledJob.update({ where: { key: "campaigns" }, data: { leaseOwner: null, leaseExpiresAt: null } });
  });

  it("a failing job is recorded with its error and scheduled for a bounded retry", async () => {
    const before = Date.now();
    const outcome = await runner.runJob({
      store,
      key: "volunteer-reminders",
      trigger: "MANUAL",
      instanceId: "me",
      handler: async () => {
        throw new Error("simulated provider outage");
      },
    });
    expect(outcome.status).toBe("FAILED");
    const job = await prisma.scheduledJob.findUniqueOrThrow({ where: { key: "volunteer-reminders" } });
    expect(job.consecutiveFailures).toBe(1);
    expect(job.lastError).toContain("simulated provider outage");
    expect(job.leaseOwner).toBeNull();
    expect(job.nextRunAt!.getTime() - before).toBeGreaterThanOrEqual(29_000);
    expect(job.nextRunAt!.getTime() - before).toBeLessThan(40_000);
  });

  it("reminders endpoint: sends fresh reminders, leaves old ones queued, and records the run", async () => {
    const org = await prisma.organization.create({ data: { name: `Scheduler Qual ${run}`, slug: `scheduler-qual-${run}` } });
    const make = (label: string, ageHours: number) =>
      prisma.emailReminderLog.create({
        data: {
          organizationId: org.id,
          reminderType: "DUES_UPCOMING",
          recipientEmail: `${label}-${run}@example.org`,
          subject: "Fictional reminder",
          createdAt: new Date(Date.now() - ageHours * HOUR),
        },
      });
    const fresh = await make("fresh", 1);
    const old = await make("old", 24 * 40);

    const status = await admin.getSchedulerStatus();
    const preview = status.jobs.find((job) => job.key === "reminders")!.backlog!;
    expect(preview.wouldProcess).toBe(1);
    expect(preview.heldBack).toBe(1);

    const { POST } = await import("@/app/api/cron/reminders/route");
    const res = await POST(cronRequest("reminders"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, processed: 1 });

    expect(sent.reminders).toEqual([`fresh-${run}@example.org`]);
    expect((await prisma.emailReminderLog.findUniqueOrThrow({ where: { id: fresh.id } })).status).toBe("SENT");
    expect((await prisma.emailReminderLog.findUniqueOrThrow({ where: { id: old.id } })).status).toBe("QUEUED");

    const recorded = await prisma.scheduledJobRun.findFirstOrThrow({ where: { jobKey: "reminders" }, orderBy: { startedAt: "desc" } });
    expect(recorded).toMatchObject({ trigger: "ENDPOINT", status: "SUCCEEDED" });
    expect(recorded.summary).toEqual({ processed: 1 });

    // A second call finds nothing new: no duplicate send.
    await POST(cronRequest("reminders"));
    expect(sent.reminders).toHaveLength(1);
  });

  it("a paused job refuses even an authenticated endpoint call", async () => {
    await admin.updateJobSettings("reminders", { paused: true }, { userId: adminUserId });
    const { POST } = await import("@/app/api/cron/reminders/route");
    const res = await POST(cronRequest("reminders"));
    expect(await res.json()).toEqual({ ok: true, skipped: "paused" });
    await admin.updateJobSettings("reminders", { paused: false }, { userId: adminUserId });
  });

  it("the endpoint still rejects a request without the secret", async () => {
    const { POST } = await import("@/app/api/cron/reminders/route");
    const res = await POST(new Request("https://portal.test/api/cron/reminders", { method: "POST" }));
    expect(res.status).toBe(401);
  });

  it("a timer tick runs only jobs that are switched on and due", async () => {
    await prisma.scheduledJob.updateMany({ data: { enabled: false, nextRunAt: null, consecutiveFailures: 0 } });
    await admin.updateJobSettings("reports", { enabled: true }, { userId: adminUserId });
    const runsBefore = await prisma.scheduledJobRun.count();
    expect(await scheduler.listDueJobKeys(new Date())).toEqual(["reports"]);

    const { schedulerTick } = await import("@/lib/scheduler/timer");
    await schedulerTick();

    const newRuns = await prisma.scheduledJobRun.findMany({ orderBy: { startedAt: "desc" }, take: (await prisma.scheduledJobRun.count()) - runsBefore });
    expect(newRuns.map((item) => [item.jobKey, item.trigger, item.status])).toEqual([["reports", "TIMER", "SUCCEEDED"]]);
    // Not due again until its interval has passed.
    expect(await scheduler.listDueJobKeys(new Date())).toEqual([]);
    await schedulerTick();
    expect(await prisma.scheduledJobRun.count()).toBe(runsBefore + 1);
    await admin.updateJobSettings("reports", { enabled: false }, { userId: adminUserId });
  });
});
