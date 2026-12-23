import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addDays, storedDay, todayIn } from "@/lib/calendar-dates";

/**
 * Recorded payments are money that has arrived: no way in takes a day after
 * today in the organization's time zone. A post-dated check stays a pending
 * report until its day. Against a real database; everybody is made up.
 *
 * Skipped by default; run like payment-entry-safety.integration.test.ts.
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";

vi.mock("@/lib/mail", async (original) => ({ ...(await original<object>()), sendEmail: async () => ({ delivered: false }) }));
vi.mock("@/lib/notifications/send", async (original) => ({ ...(await original<object>()), sendOrganizationMemberPush: async () => undefined }));

describe.skipIf(!RUN)("payment dates", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  const zone = "Pacific/Honolulu";
  const stamp = `${Date.now()}`;
  let org: string;
  let user: string;
  let member: string;
  let fund: string;
  const today = () => todayIn(zone);
  const tomorrow = () => addDays(today(), 1);
  const refused = /can't be in the future/;
  const counts = async () => [await prisma.duesPayment.count({ where: { organizationId: org } }), await prisma.contribution.count({ where: { organizationId: org } })];

  beforeAll(async () => {
    prisma = (await import("@/lib/prisma")).prisma;
    org = (await prisma.organization.create({ data: { slug: `payment-day-${stamp}`, name: "Payment Day", primaryVertical: "CHURCH", billingExempt: true } })).id;
    await prisma.orgSettings.create({ data: { organizationId: org, contributionsEnabled: true, timezone: zone } });
    user = (await prisma.user.create({ data: { email: `payment-day-${stamp}@example.test`, passwordHash: "x" } })).id;
    member = (await prisma.orgMember.create({ data: { organizationId: org, firstName: "Dana", lastName: "Fictional" } })).id;
    fund = (await prisma.fund.create({ data: { organizationId: org, name: "General fund" } })).id;
  });
  beforeEach(async () => {
    await prisma.duesPayment.deleteMany({ where: { organizationId: org } });
    await prisma.contribution.deleteMany({ where: { organizationId: org } });
  });
  afterAll(async () => {
    await prisma.contribution.deleteMany({ where: { organizationId: org } });
    await prisma.fund.deleteMany({ where: { organizationId: org } });
    await prisma.organization.delete({ where: { id: org } });
    await prisma.user.delete({ where: { id: user } });
  });

  const dues = async (day: string) =>
    (await import("@/lib/dues-payment-creation")).resolveAndRecordDuesPayment(org, { userId: user }, { memberId: member, amount: 20, paymentDate: storedDay(day).toISOString(), method: "CHECK" });
  const gift = async (day: string) =>
    (await import("@/lib/contribution-mutations")).createContribution(org, { userId: user }, { memberId: member, amount: 20, contributionDate: storedDay(day).toISOString(), source: "MANUAL" });
  const offline = async (contributionDate: Date, extra: object = {}) =>
    (await import("@/lib/giving/offline")).recordOfflineContribution({ organizationId: org, fundId: fund, memberId: member, amount: 20, method: "CHECK", contributionDate, actorUserId: user, ...extra });
  const imported = async (day: string, postedAs: "DUES_PAYMENT" | "CONTRIBUTION") => {
    const batch = await prisma.paymentImportBatch.create({ data: { organizationId: org, sourceType: "ZELLE" } });
    const item = await prisma.paymentImportItem.create({
      data: { organizationId: org, batchId: batch.id, sourceType: "ZELLE", amount: 20, transactionDate: storedDay(day), verificationStatus: "VERIFIED", matchedMemberId: member },
    });
    const { postPaymentImportItem } = await import("@/lib/payment-reconciliation");
    return { item, post: () => postPaymentImportItem({ organizationId: org, itemId: item.id, postedAs, actorUserId: user }) };
  };
  const report = async (day: string, paymentMethod: "CHECK" | "CASH", category: "MEMBERSHIP_DUES" | "DONATION" = "MEMBERSHIP_DUES") =>
    (await import("@/lib/payment-reports")).createPaymentReportAndNotify({ organizationId: org, memberId: member, amount: 20, paymentMethod, paymentDate: storedDay(day), category });
  const approve = async (id: string) => (await import("@/lib/payment-report-mutations")).approvePaymentReport(org, { userId: user }, id);

  it("takes today, in the organization's zone and not the server's", async () => {
    expect((await dues(today())).ok).toBe(true);
    expect((await gift(today())).ok).toBe(true);
    await offline(storedDay(today()));
    for (const kind of ["DUES_PAYMENT", "CONTRIBUTION"] as const) await (await imported(today(), kind)).post();
    expect(await counts()).toEqual([2, 3]);
  });

  it("refuses tomorrow everywhere, and writes nothing", async () => {
    await expect(dues(tomorrow())).rejects.toThrow(refused);
    await expect(gift(tomorrow())).rejects.toThrow(refused);
    await expect(offline(storedDay(tomorrow()))).rejects.toThrow(refused);
    for (const kind of ["DUES_PAYMENT", "CONTRIBUTION"] as const) {
      const { item, post } = await imported(tomorrow(), kind);
      await expect(post()).rejects.toThrow(refused);
      expect((await prisma.paymentImportItem.findUnique({ where: { id: item.id } })).verificationStatus).toBe("VERIFIED");
    }
    const { runMigrationImport } = await import("@/lib/migration-import");
    await expect(runMigrationImport(org, { categories: [{ id: 1, name: "Never written" }], transactions: [{ type: "donation", amount_cents: 500, occurred_on: tomorrow() }] } as never)).rejects.toThrow(/Nothing was imported/);
    expect(await prisma.category.count({ where: { organizationId: org } })).toBe(0);
    expect(await counts()).toEqual([0, 0]);
  });

  it("an edit can't move a gift to the future; an old future date doesn't block other edits", async () => {
    const made = await gift(today());
    if (!made.ok) throw new Error("not recorded");
    const { updateContribution } = await import("@/lib/contribution-mutations");
    await expect(updateContribution(org, { userId: user }, made.data.id, { contributionDate: storedDay(tomorrow()).toISOString() })).rejects.toThrow(refused);
    await prisma.contribution.update({ where: { id: made.data.id }, data: { contributionDate: storedDay(tomorrow()) } });
    expect((await updateContribution(org, { userId: user }, made.data.id, { contributionDate: storedDay(tomorrow()).toISOString(), notes: "a note" })).ok).toBe(true);
    expect((await updateContribution(org, { userId: user }, made.data.id, { contributionDate: storedDay(today()).toISOString() })).ok).toBe(true);
  });

  it.each(["MEMBERSHIP_DUES", "DONATION"] as const)("a post-dated check stays pending until its day (%s)", async (category) => {
    await expect(report(tomorrow(), "CASH", category)).rejects.toThrow(refused);
    const row = await report(tomorrow(), "CHECK", category);
    expect(row.status).toBe("pending");
    await expect(approve(row.id)).rejects.toThrow(/stays pending/);
    expect((await prisma.paymentReport.findUnique({ where: { id: row.id } })).status).toBe("pending");
    expect(await counts()).toEqual([0, 0]);

    await prisma.paymentReport.update({ where: { id: row.id }, data: { paymentDate: storedDay(today()) } });
    expect((await approve(row.id)).ok).toBe(true);
    expect((await counts()).reduce((sum, n) => sum + n, 0)).toBe(1);
  });
});
