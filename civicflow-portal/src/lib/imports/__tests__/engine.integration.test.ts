import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Real-database test for the Resumable Import Program's engine —
 * deliberately NOT using a mocked Prisma client, mirroring the established
 * convention in this codebase (e.g. src/lib/hoa/__tests__/*-concurrency.integration.test.ts,
 * src/lib/__tests__/whatsapp-conversation-sender.integration.test.ts). The
 * mocked unit tests (engine.test.ts) can only prove the code calls the right
 * Prisma methods with the right arguments; they can't prove the atomic claim
 * actually makes two genuinely simultaneous executeBatch() calls race-safe
 * against real Postgres, or that checkMemberLimit()'s real COUNT query
 * produces the exact pause-then-resume-then-complete row counts the program
 * promises.
 *
 * analyzeBatch() itself is intentionally NOT exercised here — it requires a
 * real DigitalOcean Spaces object to read, which this test deliberately
 * avoids depending on. Rows are seeded directly via Prisma instead, which is
 * sufficient to exercise executeBatch()/resumeBatch()'s real behavior (the
 * part that most needs real-DB proof) without a live Spaces dependency.
 *
 * Skipped by default (no live DB in a normal `vitest run`) — run with:
 *   DATABASE_URL="postgresql://postgres@localhost:5433/civicflow_dev" \
 *   HOA_RUN_DB_INTEGRATION_TEST=1 \
 *     npx vitest run src/lib/imports/__tests__/engine.integration.test.ts
 * Never point this at a shared or production database; it creates and
 * deletes real rows.
 */
const DATABASE_URL = process.env.DATABASE_URL;
const RUN_INTEGRATION = Boolean(DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";

describe.skipIf(!RUN_INTEGRATION)("Resumable Import Program engine — real Postgres", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  let orgAId: string;
  let orgBId: string;
  let actorUserId: string;

  beforeAll(async () => {
    const { PrismaClient } = await import("@prisma/client");
    prisma = new PrismaClient();

    const stamp = Date.now();
    const orgA = await prisma.organization.create({
      data: { slug: `import-engine-a-${stamp}`, name: "Import Engine Test Org A", primaryVertical: "COMMUNITY", plan: "free" },
    });
    const orgB = await prisma.organization.create({
      data: { slug: `import-engine-b-${stamp}`, name: "Import Engine Test Org B", primaryVertical: "COMMUNITY", plan: "free" },
    });
    orgAId = orgA.id;
    orgBId = orgB.id;

    const actor = await prisma.user.create({ data: { email: `import-engine-actor-${stamp}@example.test`, passwordHash: "test-hash-not-real" } });
    actorUserId = actor.id;
  });

  afterAll(async () => {
    await prisma?.auditEvent.deleteMany({ where: { organizationId: { in: [orgAId, orgBId] } } }).catch(() => {});
    await prisma?.importRow.deleteMany({ where: { organizationId: { in: [orgAId, orgBId] } } }).catch(() => {});
    await prisma?.importBatch.deleteMany({ where: { organizationId: { in: [orgAId, orgBId] } } }).catch(() => {});
    await prisma?.orgMember.deleteMany({ where: { organizationId: { in: [orgAId, orgBId] } } }).catch(() => {});
    await prisma?.organization.deleteMany({ where: { id: { in: [orgAId, orgBId] } } }).catch(() => {});
    await prisma?.user.delete({ where: { id: actorUserId } }).catch(() => {});
    await prisma?.$disconnect();
  });

  async function makeBatch(organizationId: string, overrides: Record<string, unknown> = {}) {
    return prisma.importBatch.create({
      data: {
        organizationId,
        importKind: "COMMUNITY_MEMBERS",
        fileName: "members.csv",
        fileHash: `hash-${Math.random().toString(36).slice(2)}`,
        fileSizeBytes: 100,
        columnMapping: { "First Name": "firstName", "Last Name": "lastName" },
        status: "IMPORTING",
        ...overrides,
      },
    });
  }

  function normalizedRow(firstName: string) {
    return { firstName, lastName: "Test", email: null, emailError: null, phone: null, addressLine1: null, city: null, state: null, zipCode: null, joinDate: null };
  }

  it("the (batchId, rowNumber) unique constraint prevents a duplicate row from ever being inserted twice", async () => {
    const batch = await makeBatch(orgAId);
    await prisma.importRow.create({
      data: {
        batchId: batch.id,
        organizationId: orgAId,
        rowNumber: 2,
        rawData: {},
        normalizedData: normalizedRow("Jane"),
        fingerprint: "fp-1",
        status: "NEW",
      },
    });

    await expect(
      prisma.importRow.create({
        data: {
          batchId: batch.id,
          organizationId: orgAId,
          rowNumber: 2,
          rawData: {},
          normalizedData: normalizedRow("Jane"),
          fingerprint: "fp-1",
          status: "NEW",
        },
      })
    ).rejects.toThrow();

    const rows = await prisma.importRow.findMany({ where: { batchId: batch.id } });
    expect(rows).toHaveLength(1);
  });

  it("exactly one of two simultaneous executeBatch() calls on the same batch actually processes rows", async () => {
    const { executeBatch } = await import("../engine");
    const batch = await makeBatch(orgAId);
    await prisma.importRow.create({
      data: {
        batchId: batch.id,
        organizationId: orgAId,
        rowNumber: 2,
        rawData: {},
        normalizedData: normalizedRow("Concurrent"),
        fingerprint: "fp-concurrent",
        status: "NEW",
        decision: "IMPORT_NEW",
      },
    });

    const before = await prisma.orgMember.count({ where: { organizationId: orgAId, firstName: "Concurrent" } });
    await Promise.allSettled([executeBatch(batch.id, orgAId), executeBatch(batch.id, orgAId)]);
    const after = await prisma.orgMember.count({ where: { organizationId: orgAId, firstName: "Concurrent" } });

    expect(after - before).toBe(1);
  });

  // Unestra's subscriptions include unlimited ordinary members (owner
  // decision; member caps removed in 92e8690). These replace two tests that
  // expected imports to pause at the old 50-member "free" limit.

  async function seedMembers(organizationId: string, count: number, prefix: string) {
    await prisma.orgMember.createMany({
      data: Array.from({ length: count }, (_, i) => ({ organizationId, firstName: `${prefix}${i}`, lastName: "Member" })),
    });
  }
  async function seedRows(batchId: string, organizationId: string, names: string[], startRow = 2) {
    await prisma.importRow.createMany({
      data: names.map((name, i) => ({
        batchId,
        organizationId,
        rowNumber: startRow + i,
        rawData: {},
        normalizedData: normalizedRow(name),
        fingerprint: `fp-${batchId}-${startRow + i}`,
        status: "NEW" as const,
        decision: "IMPORT_NEW" as const,
      })),
    });
  }
  async function runToEnd(batchId: string, organizationId: string) {
    const { executeBatch } = await import("../engine");
    for (let tick = 0; tick < 20; tick += 1) {
      await executeBatch(batchId, organizationId);
      const b = await prisma.importBatch.findUniqueOrThrow({ where: { id: batchId } });
      if (b.status !== "IMPORTING") return b;
    }
    throw new Error("batch did not finish");
  }

  it("imports far past the old member limit, on every plan, without pausing or asking for an upgrade", async () => {
    for (const plan of ["free", "essential"]) {
      const stamp = `${plan}-${Date.now()}`;
      const org = await prisma.organization.create({
        data: { slug: `import-unlimited-${stamp}`, name: `Import Unlimited ${plan}`, primaryVertical: "COMMUNITY", plan },
      });
      try {
        await seedMembers(org.id, 60, "Existing"); // already above the old limit of 50
        const batch = await makeBatch(org.id);
        const names = Array.from({ length: 230 }, (_, i) => `Unlimited${i}`); // more than two engine ticks
        await seedRows(batch.id, org.id, names);

        const done = await runToEnd(batch.id, org.id);
        expect(done.status).toBe("COMPLETED");
        expect(done.importedCount).toBe(230);
        expect(done.blockedPlanLimitCount).toBe(0);
        expect(done.planLimitSnapshot).toBeNull();
        expect(await prisma.importRow.count({ where: { batchId: batch.id, status: "BLOCKED_PLAN_LIMIT" } })).toBe(0);
        expect(await prisma.orgMember.count({ where: { organizationId: org.id } })).toBe(290);
        // Every record is exactly what the file held.
        const created = await prisma.orgMember.findMany({ where: { organizationId: org.id, firstName: { startsWith: "Unlimited" } }, select: { firstName: true, lastName: true } });
        expect(created.map((m: { firstName: string }) => m.firstName).sort()).toEqual([...names].sort());
        expect(created.every((m: { lastName: string }) => m.lastName === "Test")).toBe(true);
        // The member count never asks for an upgrade.
        const { checkMemberLimit } = await import("@/lib/plan-gate");
        expect((await checkMemberLimit(org.id)).allowed).toBe(true);
      } finally {
        await prisma.importRow.deleteMany({ where: { organizationId: org.id } });
        await prisma.importBatch.deleteMany({ where: { organizationId: org.id } });
        await prisma.auditEvent.deleteMany({ where: { organizationId: org.id } });
        await prisma.orgMember.deleteMany({ where: { organizationId: org.id } });
        await prisma.organization.delete({ where: { id: org.id } });
      }
    }
  });

  it("running a finished batch again adds nothing, and a failed row doesn't stop the others", async () => {
    const batch = await makeBatch(orgBId);
    await seedRows(batch.id, orgBId, ["Partial0", "Partial1", "Partial2"]);
    // A row that cannot be applied: an update of a member that does not exist.
    await prisma.importRow.create({
      data: {
        batchId: batch.id,
        organizationId: orgBId,
        rowNumber: 10,
        rawData: {},
        normalizedData: normalizedRow("Ghost"),
        fingerprint: "fp-ghost",
        status: "UPDATE_AVAILABLE",
        decision: "UPDATE_EXISTING",
        matchedRecordId: "no-such-member",
      },
    });

    const done = await runToEnd(batch.id, orgBId);
    expect(done.status).toBe("COMPLETED");
    expect(done.importedCount).toBe(3);
    const failed = await prisma.importRow.findFirstOrThrow({ where: { batchId: batch.id, rowNumber: 10 } });
    expect(failed.status).toBe("FAILED");
    expect(failed.errorMessage).toBeTruthy();

    const { executeBatch } = await import("../engine");
    await executeBatch(batch.id, orgBId); // completed batch: not claimable, nothing happens
    expect(await prisma.orgMember.count({ where: { organizationId: orgBId, firstName: { startsWith: "Partial" } } })).toBe(3);
  });

  it("an interrupted batch (its worker stopped mid-way) is picked up later and finishes each row once", async () => {
    const { executeBatch, CLAIM_STALE_AFTER_MS } = await import("../engine");
    const batch = await makeBatch(orgBId);
    await seedRows(batch.id, orgBId, Array.from({ length: 6 }, (_, i) => `Interrupted${i}`));
    // Simulate a crash: two rows done, the batch still claimed by a worker that went away.
    const firstTwo = await prisma.importRow.findMany({ where: { batchId: batch.id }, orderBy: { rowNumber: "asc" }, take: 2 });
    for (const row of firstTwo) {
      const m = await prisma.orgMember.create({ data: { organizationId: orgBId, firstName: (row.normalizedData as { firstName: string }).firstName, lastName: "Test" } });
      await prisma.importRow.update({ where: { id: row.id }, data: { status: "IMPORTED", importedRecordId: m.id } });
    }
    await prisma.importBatch.update({ where: { id: batch.id }, data: { claimedAt: new Date() } });

    // While the claim is fresh, nobody else processes the batch.
    await executeBatch(batch.id, orgBId);
    expect((await prisma.importBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("IMPORTING");
    expect(await prisma.orgMember.count({ where: { organizationId: orgBId, firstName: { startsWith: "Interrupted" } } })).toBe(2);

    // Once the claim is stale, the next run finishes the rest.
    await prisma.importBatch.update({ where: { id: batch.id }, data: { claimedAt: new Date(Date.now() - CLAIM_STALE_AFTER_MS - 1000) } });
    const done = await runToEnd(batch.id, orgBId);
    expect(done.status).toBe("COMPLETED");
    expect(await prisma.orgMember.count({ where: { organizationId: orgBId, firstName: { startsWith: "Interrupted" } } })).toBe(6);
  });

  it("an update row can only change a member of the importing organization", async () => {
    const victim = await prisma.orgMember.create({ data: { organizationId: orgBId, firstName: "OtherOrg", lastName: "Untouched" } });
    const batch = await makeBatch(orgAId);
    await prisma.importRow.create({
      data: {
        batchId: batch.id,
        organizationId: orgAId,
        rowNumber: 2,
        rawData: {},
        normalizedData: normalizedRow("Overwritten"),
        fingerprint: "fp-cross-org",
        status: "UPDATE_AVAILABLE",
        decision: "UPDATE_EXISTING",
        matchedRecordId: victim.id,
      },
    });
    await runToEnd(batch.id, orgAId);
    const row = await prisma.importRow.findFirstOrThrow({ where: { batchId: batch.id } });
    expect(row.status).toBe("FAILED");
    const after = await prisma.orgMember.findUniqueOrThrow({ where: { id: victim.id } });
    expect([after.firstName, after.lastName]).toEqual(["OtherOrg", "Untouched"]);
  });

  it("ordinary members never use administrator seats", async () => {
    const { getAdminSeatSummary } = await import("@/lib/admin-seats");
    const before = await getAdminSeatSummary(orgAId);
    const batch = await makeBatch(orgAId);
    await seedRows(batch.id, orgAId, Array.from({ length: 40 }, (_, i) => `SeatCheck${i}`));
    await runToEnd(batch.id, orgAId);
    const after = await getAdminSeatSummary(orgAId);
    expect(after.usedAdminSeats).toBe(before.usedAdminSeats);
    expect(after.effectiveAdminSeatLimit).toBe(before.effectiveAdminSeatLimit);
  });

  it("findExistingBatchByHash is scoped to the organization — a hash match in a different org is never revealed", async () => {
    const { findExistingBatchByHash } = await import("../file-identity");
    const sharedHash = `shared-hash-${Date.now()}`;
    await makeBatch(orgAId, { fileHash: sharedHash, status: "COMPLETED" });

    const matchInOwnOrg = await findExistingBatchByHash(orgAId, "COMMUNITY_MEMBERS", sharedHash);
    const matchInOtherOrg = await findExistingBatchByHash(orgBId, "COMMUNITY_MEMBERS", sharedHash);

    expect(matchInOwnOrg).not.toBeNull();
    expect(matchInOtherOrg).toBeNull();
  });

  it("transitionImportBatch throws for a batchId that belongs to a different organization (tenant isolation)", async () => {
    const { transitionImportBatch } = await import("../batch-state-machine");
    const { ImportError } = await import("../errors");
    const batch = await makeBatch(orgAId, { status: "UPLOADED" });

    await expect(transitionImportBatch({ batchId: batch.id, organizationId: orgBId, to: "ANALYZING" })).rejects.toBeInstanceOf(ImportError);
  });
});
