import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Fault 7, against a real database: two payments for the same dues charge at
 * the same moment must both count. Before the repair each started from the
 * same old balance, and the second write replaced the first.
 *
 * Only the signed-in person is a stand-in. All people and organizations are
 * made up; no money moves.
 *
 * Skipped by default. Run with:
 *   DATABASE_URL="postgresql://postgres@localhost:5546/<local test db>" \
 *   HOA_RUN_DB_INTEGRATION_TEST=1 npx vitest run src/lib/__tests__/payment-concurrency.integration.test.ts
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";

const state = vi.hoisted(() => ({ session: null as null | Record<string, unknown> }));
vi.mock("next-auth", async (original) => ({ ...(await original<object>()), getServerSession: async () => state.session }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));

describe.skipIf(!RUN)("payment concurrency (fault 7)", () => {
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
      data: { slug: `pay-conc-${label}-${stamp}`, name: `Payment Concurrency ${label}`, primaryVertical: "COMMUNITY", billingExempt: true },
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

  // ---------------------------------------------------------------- fault 7

  describe("fault 7: payments at the same moment all count", () => {
    it("ten staff entries of $6 for a $60 charge, all at once, leave it paid in full", async () => {
      const { resolveAndRecordDuesPayment } = await import("@/lib/dues-payment-creation");
      const c = await charge(a, 60);
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          resolveAndRecordDuesPayment(a.id, { userId: a.admin }, {
            duesChargeId: c.id,
            amount: 6,
            paymentDate: new Date("2026-03-01T00:00:00Z").toISOString(),
            method: "CHECK",
            reference: `check-${stamp}-${i}`,
          })
        )
      );
      expect(results.every((r) => r.ok)).toBe(true);
      const after = await reload(c.id);
      expect(Number(after.amountPaid)).toBe(60);
      expect(after.status).toBe("PAID");
      expect(await paymentsFor(c.id)).toHaveLength(10);
    });

    it("an online payment that read the balance before another payment still adds to it (stale balance)", async () => {
      const { recordDuesPayment } = await import("@/lib/dues-payments");
      const c = await charge(a, 50);
      const stale = { id: c.id, amountPaid: c.amountPaid, amountDue: c.amountDue };
      await recordDuesPayment({ organizationId: a.id, memberId: a.memberId, duesChargeId: c.id, amount: 20, paymentDate: new Date(), method: "CASH", charge: stale, overpaymentConfirmed: true });
      // This is how a Stripe notice and a payment report pass the charge: as read earlier.
      await recordDuesPayment({ organizationId: a.id, memberId: a.memberId, duesChargeId: c.id, amount: 30, paymentDate: new Date(), method: "STRIPE", charge: stale, overpaymentConfirmed: true });
      const after = await reload(c.id);
      expect(Number(after.amountPaid)).toBe(50);
      expect(after.status).toBe("PAID");
    });

    it("cents add up exactly (0.10 + 0.20 is 0.30, not 0.30000000000000004)", async () => {
      const { recordDuesPayment } = await import("@/lib/dues-payments");
      const c = await charge(a, 0.3);
      await recordDuesPayment({ organizationId: a.id, memberId: a.memberId, duesChargeId: c.id, amount: 0.1, paymentDate: new Date(), method: "CASH", charge: c, overpaymentConfirmed: true });
      await recordDuesPayment({ organizationId: a.id, memberId: a.memberId, duesChargeId: c.id, amount: 0.2, paymentDate: new Date(), method: "CASH", charge: c, overpaymentConfirmed: true });
      const after = await reload(c.id);
      expect(after.amountPaid.toString()).toBe("0.3");
      expect(after.status).toBe("PAID");
    });

    it("two imported payments posted to the same charge at once both count", async () => {
      const { postPaymentImportItem } = await import("@/lib/payment-reconciliation");
      const c = await charge(a, 45);
      const batch = await prisma.paymentImportBatch.create({ data: { organizationId: a.id, sourceType: "ZELLE", status: "PARSED" } });
      const items = await Promise.all(
        [20, 25].map((amount, i) =>
          prisma.paymentImportItem.create({
            data: {
              organizationId: a.id,
              batchId: batch.id,
              sourceType: "ZELLE",
              externalTransactionId: `zelle-${stamp}-${i}`,
              transactionDate: new Date("2026-03-02T00:00:00Z"),
              amount,
              verificationStatus: "VERIFIED",
              matchedMemberId: a.memberId,
            },
          })
        )
      );
      await Promise.all(items.map((item: { id: string }) => postPaymentImportItem({ organizationId: a.id, itemId: item.id, postedAs: "DUES_PAYMENT", duesChargeId: c.id })));
      const after = await reload(c.id);
      expect(Number(after.amountPaid)).toBe(45);
      expect(after.status).toBe("PAID");
    });

    it("an adjustment saved while a payment is being recorded sees that payment", async () => {
      const { createDuesAdjustment } = await import("@/lib/dues-adjustments");
      const { recordDuesPayment } = await import("@/lib/dues-payments");
      const c = await charge(a, 100);
      await Promise.all([
        recordDuesPayment({ organizationId: a.id, memberId: a.memberId, duesChargeId: c.id, amount: 60, paymentDate: new Date(), method: "CASH", charge: c, overpaymentConfirmed: true }),
        createDuesAdjustment(a.id, { userId: a.admin }, { memberId: a.memberId, duesChargeId: c.id, adjustmentType: "CREDIT", amount: 40, reason: "Volunteer credit" }),
      ]);
      const after = await reload(c.id);
      expect(Number(after.amountPaid)).toBe(60);
      // Whichever ran second saw the other: 60 paid + 40 credit settles the charge.
      expect(after.status).toBe("PAID");
    });

    it("a payment can't be applied to another organization's charge; nothing is recorded", async () => {
      const { recordDuesPayment } = await import("@/lib/dues-payments");
      const foreign = await charge(b, 30);
      await expect(
        recordDuesPayment({ organizationId: a.id, memberId: a.memberId, duesChargeId: foreign.id, amount: 30, paymentDate: new Date(), method: "CASH", charge: foreign, overpaymentConfirmed: true })
      ).rejects.toThrow("not found in organization");
      expect(Number((await reload(foreign.id)).amountPaid)).toBe(0);
      expect(await prisma.duesPayment.count({ where: { organizationId: a.id, duesChargeId: foreign.id } })).toBe(0);
    });
  });
});
