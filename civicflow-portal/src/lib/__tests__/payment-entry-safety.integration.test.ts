import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Fault 12, against a real database: the same hand-entered payment or import
 * sent twice (a second press, two devices, the same file again) must be
 * recorded once.
 *
 * Only the signed-in person is a stand-in. All people and organizations are
 * made up; no money moves.
 *
 * Skipped by default. Run with:
 *   DATABASE_URL="postgresql://postgres@localhost:5546/<local test db>" \
 *   HOA_RUN_DB_INTEGRATION_TEST=1 npx vitest run src/lib/__tests__/payment-entry-safety.integration.test.ts
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";

const state = vi.hoisted(() => ({ session: null as null | Record<string, unknown> }));
vi.mock("next-auth", async (original) => ({ ...(await original<object>()), getServerSession: async () => state.session }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));

describe.skipIf(!RUN)("payment entry safety (fault 12)", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  const stamp = `${Date.now()}`;
  const ids = { orgs: [] as string[], users: [] as string[] };
  type Org = { id: string; admin: string; memberId: string; accountId: string; fundId: string };
  let a: Org;
  let b: Org;
  let n = 0;

  async function makeOrg(label: string): Promise<Org> {
    const org = await prisma.organization.create({
      // Churches: these organizations record offline gifts, a church module.
      data: { slug: `pay-safety-${label}-${stamp}`, name: `Payment Safety ${label}`, primaryVertical: "CHURCH", billingExempt: true },
    });
    ids.orgs.push(org.id);
    await prisma.orgSettings.create({ data: { organizationId: org.id, contributionsEnabled: true } });
    const admin = await prisma.user.create({ data: { email: `admin-${label}-${stamp}@example.test`, passwordHash: "x" } });
    ids.users.push(admin.id);
    await prisma.organizationMembership.create({ data: { userId: admin.id, organizationId: org.id, role: "ORG_ADMIN", status: "active" } });
    const member = await prisma.orgMember.create({
      data: { organizationId: org.id, firstName: "Dana", lastName: "Fictional", email: `dana-${label}-${stamp}@example.test` },
    });
    const account = await prisma.duesAccount.create({ data: { organizationId: org.id, memberId: member.id, name: "Annual dues", frequency: "annual" } });
    const fund = await prisma.fund.create({ data: { organizationId: org.id, name: "General fund" } });
    return { id: org.id, admin: admin.id, memberId: member.id, accountId: account.id, fundId: fund.id };
  }

  async function charge(org: Org, amountDue: number) {
    n += 1;
    return prisma.duesCharge.create({
      data: {
        organizationId: org.id,
        memberId: org.memberId,
        duesAccountId: org.accountId,
        amountDue,
        dueDate: new Date(Date.UTC(2026, 0, n)),
        periodStart: new Date(Date.UTC(2020, 0, n)),
        periodEnd: new Date(Date.UTC(2020, 1, n)),
      },
    });
  }

  const reload = (id: string) => prisma.duesCharge.findUnique({ where: { id } });
  const paymentsFor = (chargeId: string) => prisma.duesPayment.findMany({ where: { duesChargeId: chargeId } });
  const asStaff = (org: Org) => {
    state.session = { userId: org.admin, userEmail: "admin@example.test", organizationId: org.id, role: "ORG_ADMIN" };
  };

  beforeAll(async () => {
    prisma = (await import("@/lib/prisma")).prisma;
    a = await makeOrg("a");
    b = await makeOrg("b");
  });

  afterAll(async () => {
    if (!prisma) return;
    for (const organizationId of ids.orgs) {
      await prisma.paymentImportItem.deleteMany({ where: { organizationId } });
      await prisma.paymentImportBatch.deleteMany({ where: { organizationId } });
      await prisma.duesAdjustment.deleteMany({ where: { organizationId } });
      await prisma.duesPayment.deleteMany({ where: { organizationId } });
      await prisma.duesCharge.deleteMany({ where: { organizationId } });
      await prisma.duesAccount.deleteMany({ where: { organizationId } });
      await prisma.contribution.updateMany({ where: { organizationId }, data: { correctedById: null, correctionOfId: null } });
      await prisma.contribution.deleteMany({ where: { organizationId } });
      await prisma.fund.deleteMany({ where: { organizationId } });
      await prisma.auditEvent.deleteMany({ where: { organizationId } });
      await prisma.memberTimelineEvent.deleteMany({ where: { organizationId } }).catch(() => undefined);
      await prisma.orgMember.deleteMany({ where: { organizationId } });
      await prisma.organizationMembership.deleteMany({ where: { organizationId } });
      await prisma.orgSettings.deleteMany({ where: { organizationId } });
      await prisma.organization.delete({ where: { id: organizationId } });
    }
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } });
    await prisma.$disconnect();
  });

  // --------------------------------------------------------------- fault 12

  describe("fault 12: the same entry is recorded once", () => {
    const entry = (org: Org, chargeId: string, extra: Record<string, unknown> = {}) => ({
      duesChargeId: chargeId,
      amount: 25,
      paymentDate: new Date("2026-03-05T00:00:00Z").toISOString(),
      method: "CASH" as const,
      ...extra,
    });

    it("the same dues entry sent twice at once is recorded once; the second is told why", async () => {
      const { resolveAndRecordDuesPayment } = await import("@/lib/dues-payment-creation");
      const c = await charge(a, 50);
      const results = await Promise.all([
        resolveAndRecordDuesPayment(a.id, { userId: a.admin }, entry(a, c.id)),
        resolveAndRecordDuesPayment(a.id, { userId: a.admin }, entry(a, c.id)),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      const refused = results.find((r) => !r.ok) as { status: number; error: string };
      expect(refused.status).toBe(409);
      expect(refused.error).toMatch(/already recorded/);
      expect(await paymentsFor(c.id)).toHaveLength(1);
      expect(Number((await reload(c.id)).amountPaid)).toBe(25);
    });

    it("a second, separate payment with the same figures is accepted when it has its own reference", async () => {
      const { resolveAndRecordDuesPayment } = await import("@/lib/dues-payment-creation");
      const c = await charge(a, 50);
      expect((await resolveAndRecordDuesPayment(a.id, { userId: a.admin }, entry(a, c.id))).ok).toBe(true);
      expect((await resolveAndRecordDuesPayment(a.id, { userId: a.admin }, entry(a, c.id))).ok).toBe(false);
      expect((await resolveAndRecordDuesPayment(a.id, { userId: a.admin }, entry(a, c.id, { reference: `receipt-${stamp}-2` }))).ok).toBe(true);
      expect(Number((await reload(c.id)).amountPaid)).toBe(50);
    });

    it("a check number already recorded for the member is refused, even later and spelled differently", async () => {
      const { resolveAndRecordDuesPayment } = await import("@/lib/dues-payment-creation");
      const c = await charge(a, 100);
      const ref = `Check ${stamp}`;
      expect((await resolveAndRecordDuesPayment(a.id, { userId: a.admin }, entry(a, c.id, { method: "CHECK", reference: ref }))).ok).toBe(true);
      const again = await resolveAndRecordDuesPayment(a.id, { userId: a.admin }, entry(a, c.id, { method: "CHECK", amount: 30, reference: `  check   ${stamp} ` }));
      expect(again).toMatchObject({ ok: false, status: 409 });
      expect(await paymentsFor(c.id)).toHaveLength(1);
    });

    it("an entry in one organization never blocks the same entry in another", async () => {
      const { resolveAndRecordDuesPayment } = await import("@/lib/dues-payment-creation");
      const ca = await charge(a, 50);
      const cb = await charge(b, 50);
      const ref = `shared-ref-${stamp}`;
      expect((await resolveAndRecordDuesPayment(a.id, { userId: a.admin }, entry(a, ca.id, { reference: ref }))).ok).toBe(true);
      expect((await resolveAndRecordDuesPayment(b.id, { userId: b.admin }, entry(b, cb.id, { reference: ref }))).ok).toBe(true);
    });

    it("an offline gift sent twice at once is recorded once", async () => {
      const { recordOfflineContribution } = await import("@/lib/giving/offline");
      const gift = {
        organizationId: a.id,
        fundId: a.fundId,
        amount: 40,
        method: "CHECK" as const,
        contributionDate: new Date("2026-03-06T00:00:00Z"),
        memberId: a.memberId,
        reference: `gift-${stamp}`,
        actorUserId: a.admin,
      };
      const results = await Promise.allSettled([recordOfflineContribution(gift), recordOfflineContribution(gift)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(refused.reason).toMatchObject({ status: 409 });
      expect(await prisma.contribution.count({ where: { organizationId: a.id, notes: { startsWith: `Ref: gift-${stamp}` } } })).toBe(1);
    });

    it("an anonymous gift and a named gift with the same figures are both kept", async () => {
      const { recordOfflineContribution } = await import("@/lib/giving/offline");
      const base = { organizationId: a.id, fundId: a.fundId, amount: 15, method: "CASH" as const, contributionDate: new Date("2026-03-07T00:00:00Z"), actorUserId: a.admin };
      await recordOfflineContribution({ ...base, anonymous: true });
      await recordOfflineContribution({ ...base, contributorName: `Casey ${stamp}` });
      await expect(recordOfflineContribution({ ...base, anonymous: true })).rejects.toMatchObject({ status: 409 });
      expect(await prisma.contribution.count({ where: { organizationId: a.id, amount: 15, contributionDate: base.contributionDate } })).toBe(2);
    });

    it("two different corrections of the same gift at once: only one stands, the other changes nothing, nothing is deleted", async () => {
      const { recordOfflineContribution, correctOfflineContribution } = await import("@/lib/giving/offline");
      const original = await recordOfflineContribution({
        organizationId: a.id, fundId: a.fundId, amount: 70, method: "CHECK", contributionDate: new Date("2026-03-08T00:00:00Z"), memberId: a.memberId, reference: `orig-${stamp}`, actorUserId: a.admin,
      });
      const fix = (amount: number) =>
        correctOfflineContribution({
          organizationId: a.id,
          contributionId: original.id,
          reason: "Wrong amount",
          corrected: { fundId: a.fundId, amount, method: "CHECK", contributionDate: new Date("2026-03-08T00:00:00Z"), memberId: a.memberId, reference: `fix-${stamp}-${amount}` },
          actorUserId: a.admin,
        });
      const results = await Promise.allSettled([fix(75), fix(80)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rows = await prisma.contribution.findMany({ where: { organizationId: a.id, notes: { contains: `-${stamp}` }, OR: [{ id: original.id }, { notes: { startsWith: "Ref: fix-" } }] } });
      expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
      expect(rows).toHaveLength(2);
      // Only one gift is counted: one replacement stands, and the original is voided and points to it.
      expect(rows.find((r: { id: string }) => r.id === original.id)).toMatchObject({ correctedById: rows.find((r: { id: string }) => r.id !== original.id)!.id });
      expect(rows.filter((r: { voidedAt: Date | null }) => r.voidedAt === null)).toHaveLength(1);
    });

    it("a correction may keep the gift's check number; a new gift with that number is still refused", async () => {
      const { recordOfflineContribution, correctOfflineContribution } = await import("@/lib/giving/offline");
      const gift = { organizationId: a.id, fundId: a.fundId, method: "CHECK" as const, contributionDate: new Date("2026-03-10T00:00:00Z"), memberId: a.memberId, reference: `1042-${stamp}`, actorUserId: a.admin };
      const original = await recordOfflineContribution({ ...gift, amount: 50 });
      const { fundId, method, contributionDate, memberId, reference } = gift;
      const fixed = await correctOfflineContribution({
        organizationId: a.id, contributionId: original.id, reason: "Amount was misread", actorUserId: a.admin,
        corrected: { fundId, method, contributionDate, memberId, reference, amount: 500 },
      });
      expect(fixed).toBeTruthy();
      const counted = await prisma.contribution.findMany({ where: { organizationId: a.id, notes: { startsWith: `Ref: 1042-${stamp}` }, voidedAt: null } });
      expect(counted.map((g: { amount: unknown }) => Number(g.amount))).toEqual([500]);
      await expect(recordOfflineContribution({ ...gift, amount: 25 })).rejects.toMatchObject({ status: 409 });
    });

    it("the same PTA family payment sent twice at once is recorded once", async () => {
      const { recordManualPtaDuesPayment } = await import("@/lib/labs/pta/dues");
      const c = await charge(a, 50);
      const household = await prisma.ptaHousehold.create({ data: { organizationId: a.id, displayName: "Fictional family", schoolYear: "2026-2027", orgMemberId: a.memberId } });
      const pay = () =>
        recordManualPtaDuesPayment({ organizationId: a.id, householdId: household.id, duesChargeId: c.id, amountCents: 2500, method: "CASH", paymentDate: new Date("2026-03-09T00:00:00Z"), actorUserId: a.admin });
      const results = await Promise.allSettled([pay(), pay()]);
      await prisma.ptaHousehold.delete({ where: { id: household.id } });
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
      expect(Number((await reload(c.id)).amountPaid)).toBe(25);
    });

    describe("importing the same file again", () => {
      const post = async (org: Org, csvText: string, sourceType = "ZELLE") => {
        asStaff(org);
        const { POST } = await import("@/app/api/payments/imports/route");
        const response = await POST(new Request("https://portal.test/api/payments/imports", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceType, csvText }) }));
        return { status: response.status, body: await response.json() };
      };
      const count = (org: Org, sourceType = "ZELLE") => prisma.paymentImportItem.count({ where: { organizationId: org.id, sourceType } });

      it("rows with a transaction id are added once", async () => {
        const csv = `Payer Email,Amount,Transaction ID,Date\ndana@example.test,10.00,T-${stamp}-1,2026-03-10\ndana@example.test,12.00,T-${stamp}-2,2026-03-10\n`;
        const before = await count(a);
        expect((await post(a, csv)).body.alreadyImported).toBe(0);
        expect((await post(a, csv)).body.alreadyImported).toBe(2);
        expect((await count(a)) - before).toBe(2);
      });

      it("rows without a transaction id are added once; identical rows in one file stay separate payments", async () => {
        const csv = `Name,Amount,Date,Memo\nSam ${stamp},20.00,2026-03-11,dues\nSam ${stamp},20.00,2026-03-11,dues\nLee ${stamp},5.00,2026-03-11,gift\n`;
        await post(a, csv, "VENMO");
        expect(await count(a, "VENMO")).toBe(3);
        const again = await post(a, csv, "VENMO");
        expect(again.body.alreadyImported).toBe(3);
        expect(await count(a, "VENMO")).toBe(3);
        // A later file with one more identical row adds just that row.
        const more = `${csv}Sam ${stamp},20.00,2026-03-11,dues\n`;
        expect((await post(a, more, "VENMO")).body.alreadyImported).toBe(3);
        expect(await count(a, "VENMO")).toBe(4);
      });

      it("the same file uploaded twice at once is added once", async () => {
        const csv = `Name,Amount,Date,Memo\nRiver ${stamp},33.00,2026-03-12,dues\nRiver ${stamp},34.00,2026-03-12,dues\n`;
        await Promise.all([post(a, csv, "PAYPAL"), post(a, csv, "PAYPAL")]);
        expect(await count(a, "PAYPAL")).toBe(2);
      });

      it("another organization's identical file is its own", async () => {
        const csv = `Name,Amount,Date,Memo\nRiver ${stamp},33.00,2026-03-12,dues\n`;
        expect((await post(b, csv, "PAYPAL")).body.alreadyImported).toBe(0);
        expect(await count(b, "PAYPAL")).toBe(1);
      });
    });
  });
});
