import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Money that goes back counts on the day it goes back, in every total, report
 * and file; the period of the payment stays as it was. Against a real
 * database, with organizations in three time zones.
 *
 *   DATABASE_URL="postgresql://…/<local test db>" HOA_RUN_DB_INTEGRATION_TEST=1 \
 *   npx vitest run src/lib/__tests__/refund-periods.integration.test.ts
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));

describe.skipIf(!RUN)("refunds count in the period in which they happen — real database", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  const tag = `rfp${Date.now().toString(36)}`;
  let officer: string;
  let n = 0;
  const day = (value: string) => new Date(`${value}T12:00:00.000Z`);

  async function organization(timezone = "America/New_York") {
    const id = (await prisma.organization.create({ data: { slug: `${tag}-${++n}`, name: "Fictional Association", primaryVertical: "CHURCH", billingExempt: true, settings: { create: { timezone, contributionsEnabled: true } } } })).id;
    const member = (await prisma.orgMember.create({ data: { organizationId: id, firstName: "Ann", lastName: "Example" } })).id;
    return { id, member, timezone };
  }
  type Org = Awaited<ReturnType<typeof organization>>;
  const gift = (org: Org, amount: number, on: string, more: object = {}) =>
    prisma.contribution.create({ data: { organizationId: org.id, memberId: org.member, amount, contributionDate: day(on), paymentMethod: "CASH", ...more } });
  const cardGift = (org: Org, amount: number, on: string, more: object = {}) =>
    gift(org, amount, on, { paymentMethod: "STRIPE", providerPaymentIntentId: `pi_${tag}_${++n}`, ...more });
  async function stripeRefund(row: { organizationId: string; providerPaymentIntentId: string | null }, cents: number, at: string, id = `re_${tag}_${++n}`, status = "succeeded") {
    const { applyProviderRefund } = await import("@/lib/giving/refunds");
    return { id, result: await applyProviderRefund({ organizationId: row.organizationId, providerPaymentIntentId: row.providerPaymentIntentId!, providerRefundId: id, amountRefundedCents: cents, status, source: "test", refundedAt: new Date(at) }) };
  }
  const MONTHS: Record<string, [string, string]> = {
    october: ["2026-10-01", "2026-10-31"], november: ["2026-11-01", "2026-11-30"], december: ["2025-12-01", "2025-12-31"], january: ["2026-01-01", "2026-01-31"], february: ["2026-02-01", "2026-02-28"],
  };
  const report = async (org: Org, reportType: string, month: string) => {
    const { buildReport } = await import("@/lib/reports/report-builder");
    const [startDate, endDate] = MONTHS[month];
    return (await buildReport({ organizationId: org.id, reportType, timeZone: org.timezone, dateRange: { start: startDate, end: endDate }, startDate, endDate } as never)) as unknown as {
      columns: string[]; rows: Record<string, string>[]; summary: { label: string; value: unknown }[];
    };
  };
  const cents = (text: unknown) => Math.round(Number(String(text).replace(/[$,]/g, "")) * 100);
  const value = (result: Awaited<ReturnType<typeof report>>, label: string) => cents(result.summary.find((row) => row.label === label)?.value);

  /** Dues and gifts of a month, after checking that every place that totals them says the same. */
  async function month(org: Org, name: string) {
    const { getIncome } = await import("@/lib/income");
    const { runGivingReport } = await import("@/lib/giving/reports");
    const { addDays } = await import("@/lib/calendar-dates");
    const [from, to] = MONTHS[name];
    const income = await getIncome(org.id, { from, to, timeZone: org.timezone });
    const general = await report(org, "GENERAL_FINANCIAL", name);
    expect(value(general, "Total income")).toBe(income.totalCents);
    expect(value(general, "Dues collected")).toBe(income.duesCents);
    for (const [type, label, expected] of [
      ["CONTRIBUTIONS", "Total contributions", income.giftsCents], ["CAMPAIGN_PAYERS", "Total raised", income.giftsCents], ["DUES_PAYMENT_DETAIL", "Total collected", income.duesCents],
    ] as const) {
      const listed = await report(org, type, name);
      expect(value(listed, label), type).toBe(expected);
      expect(listed.rows.reduce((sum, row) => sum + cents(row.Amount), 0), `${type}, line by line`).toBe(expected);
    }
    expect(value(await report(org, "MONTHLY_DUES_COLLECTION", name), "Dues collected")).toBe(income.duesCents);
    for (const type of ["summary", "by-fund", "by-program", "methods"] as const) {
      const giving = await runGivingReport(org.id, type, { from, to: addDays(to, 1) });
      expect(giving.rows.reduce((sum, row) => sum + cents(row[2]), 0), type).toBe(income.giftsCents);
    }
    return { gifts: income.giftsCents / 100, dues: income.duesCents / 100 };
  }
  const refundByHand = async (row: { id: string; organizationId: string }, amount: number | null, refundedOn: string, requestKey = `key-${++n}-${tag}`) =>
    (await import("@/lib/giving/refunds")).recordOfflineRefund({ organizationId: row.organizationId, contributionId: row.id, amount, reason: "Fictional reason", refundedOn, requestKey, actorUserId: officer });

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    officer = (await prisma.user.create({ data: { email: `${tag}@example.test`, passwordHash: "x" } })).id;
  });
  afterAll(() => prisma?.$disconnect());

  it("a refund after New Year leaves the old year's report as it was, line for line", async () => {
    const org = await organization();
    const row = await cardGift(org, 100, "2025-12-10");
    await gift(org, 30, "2026-01-05");
    const [list, general] = [await report(org, "CONTRIBUTIONS", "december"), await report(org, "GENERAL_FINANCIAL", "december")];
    expect((await stripeRefund(row, 4000, "2026-01-15T15:00:00Z")).result).toBe("APPLIED");
    expect(await month(org, "december")).toEqual({ gifts: 100, dues: 0 });
    expect((await report(org, "CONTRIBUTIONS", "december")).rows).toEqual(list.rows);
    expect((await report(org, "GENERAL_FINANCIAL", "december")).rows).toEqual(general.rows);
    expect(await month(org, "january")).toEqual({ gifts: -10, dues: 0 });
    const refund = (await report(org, "CONTRIBUTIONS", "january")).rows.find((line) => line.Type === "Refund");
    expect(refund).toMatchObject({ Date: "Jan 15, 2026", Amount: "-$40.00", "Original Payment Date": "Dec 10, 2025", Member: "Ann Example" });
    // The files say the same, with the refund as a number that a spreadsheet can add up.
    const { exportReportCsv, exportReportXlsx } = await import("@/lib/reports/exporters");
    const january = (await report(org, "CONTRIBUTIONS", "january")) as never;
    expect(exportReportCsv(january).toString()).toContain('"Jan 15, 2026",Refund,Ann Example,-$40.00');
    const ExcelJS = (await import("exceljs")).default;
    const book = new ExcelJS.Workbook();
    await book.xlsx.load((await exportReportXlsx(january)) as never);
    expect(JSON.stringify(book.worksheets[0].getSheetValues())).toContain('"-$40.00"');
    // The gift itself is untouched, and what is left of it is right.
    const { netGift } = await import("@/lib/giving/net-gift");
    const now = await prisma.contribution.findUniqueOrThrow({ where: { id: row.id } });
    expect([Number(now.amount), now.contributionDate, netGift(now)]).toEqual([100, day("2025-12-10"), 60]);
  });

  it.each([
    // The same instants: still 31 December in New York and Honolulu, already January in Tokyo.
    ["America/New_York", "2026-01-01T04:59:59Z", "december"], ["America/New_York", "2026-01-01T05:00:00Z", "january"],
    ["America/New_York", "2026-01-01T00:00:00Z", "december"],
    ["Pacific/Honolulu", "2026-01-01T05:00:00Z", "december"], ["Pacific/Honolulu", "2026-01-01T10:00:00Z", "january"],
    ["Asia/Tokyo", "2025-12-31T14:59:59Z", "december"], ["Asia/Tokyo", "2025-12-31T15:00:00Z", "january"],
  ])("year end in %s: a refund at %s belongs to %s", async (zone, at, expected) => {
    const org = await organization(zone);
    await stripeRefund(await cardGift(org, 50, "2025-12-01"), 5000, at);
    expect((await month(org, "december")).gifts).toBe(expected === "december" ? 0 : 50);
    expect((await month(org, "january")).gifts).toBe(expected === "january" ? -50 : 0);
  });

  it.each([["2026-11-01T03:59:59Z", "october"], ["2026-11-01T04:00:00Z", "november"], ["2026-11-01T06:30:00Z", "november"]])(
    "the month end on which the clocks change: a refund at %s belongs to %s",
    async (at, expected) => {
      const org = await organization();
      await stripeRefund(await cardGift(org, 50, "2026-10-01"), 5000, at);
      expect((await month(org, "october")).gifts).toBe(expected === "october" ? 0 : 50);
      expect((await month(org, "november")).gifts).toBe(expected === "november" ? -50 : 0);
    }
  );

  it("a payment typed as 1 January is on 1 January in every report and file, in every zone", async () => {
    const { exportReportCsv } = await import("@/lib/reports/exporters");
    for (const zone of ["America/New_York", "Asia/Tokyo", "Pacific/Honolulu", "UTC"]) {
      const org = await organization(zone);
      await prisma.duesPayment.create({ data: { organizationId: org.id, memberId: org.member, amount: 25, paymentDate: day("2026-01-01"), method: "CASH" } });
      await gift(org, 10, "2026-01-01");
      expect(await month(org, "january"), zone).toEqual({ gifts: 10, dues: 25 });
      expect(await month(org, "december"), zone).toEqual({ gifts: 0, dues: 0 });
      const listed = await report(org, "DUES_PAYMENT_DETAIL", "january");
      expect(listed.rows[0].Date).toBe("Jan 1, 2026");
      expect(exportReportCsv(listed as never).toString()).toContain('"Jan 1, 2026",Payment,Ann Example');
    }
  });

  it("partial refunds in two months, the last one with the cost coverage: never more than the gift", async () => {
    const org = await organization();
    const row = await cardGift(org, 100, "2025-12-10", { totalChargedAmount: 103 });
    const first = await stripeRefund(row, 5000, "2026-01-10T12:00:00Z");
    await stripeRefund(row, 5300, "2026-02-10T12:00:00Z");
    // Stripe repeats its notices.
    expect((await stripeRefund(row, 5000, "2026-01-10T12:00:00Z", first.id)).result).toBe("DUPLICATE");
    expect([(await month(org, "december")).gifts, (await month(org, "january")).gifts, (await month(org, "february")).gifts]).toEqual([100, -50, -50]);
  });

  it("a refund that the bank rejects later is one more entry, and the earlier month keeps its report", async () => {
    const org = await organization();
    const row = await cardGift(org, 80, "2025-12-10");
    const { id } = await stripeRefund(row, 8000, "2026-01-10T12:00:00Z");
    expect((await stripeRefund(row, 8000, "2026-01-10T12:00:00Z", id, "failed")).result).toBe("FAILED");
    expect((await month(org, "january")).gifts).toBe(-80);
    const { totalNetGifts } = await import("@/lib/giving/gift-totals");
    expect(await totalNetGifts({ organizationId: org.id })).toBe(80);
    expect(await totalNetGifts({ organizationId: org.id }, { timeZone: org.timezone })).toBe(80);
  });

  it("a lost dispute counts when it is lost; an open one doesn't", async () => {
    const org = await organization();
    const row = await cardGift(org, 60, "2025-12-10");
    const { applyDisputeStatus } = await import("@/lib/giving/refunds");
    const say = (disputeStatus: string, at: string) => applyDisputeStatus({ organizationId: org.id, providerPaymentIntentId: row.providerPaymentIntentId!, disputeStatus, at: new Date(at) });
    await say("needs_response", "2026-01-10T12:00:00Z");
    expect((await month(org, "january")).gifts).toBe(0);
    await say("lost", "2026-02-03T12:00:00Z");
    await say("lost", "2026-03-03T12:00:00Z");
    expect([(await month(org, "december")).gifts, (await month(org, "january")).gifts, (await month(org, "february")).gifts]).toEqual([60, 0, -60]);
  });

  it("refunds from before single refunds were kept, and before their day was, still count once", async () => {
    const org = await organization();
    await cardGift(org, 40, "2025-12-10", { refundedAmount: 15, refundedAt: new Date("2026-01-20T17:00:00Z") });
    const row = await cardGift(org, 40, "2025-12-11", { refundedAmount: 10, refundedAt: new Date("2026-02-02T17:00:00Z") });
    await prisma.contributionRefundEvent.create({ data: { organizationId: org.id, contributionId: row.id, providerRefundId: `re_old_${tag}`, amountCents: 1000, status: "succeeded", source: "old", createdAt: new Date("2026-02-02T17:00:00Z") } });
    expect([(await month(org, "december")).gifts, (await month(org, "january")).gifts, (await month(org, "february")).gifts]).toEqual([80, -15, -10]);
  });

  it("a cash gift paid back by hand: once, never too much, not one's own, and the gift stays", async () => {
    const org = await organization();
    const row = await gift(org, 100, "2025-12-10");
    const key = `same-key-${tag}`;
    const both = await Promise.all([refundByHand(row, 30, "2026-01-12", key), refundByHand(row, 30, "2026-01-12", key)]);
    expect(both.map((answer) => answer.repeated).sort()).toEqual([false, true]);
    await expect(refundByHand(row, 71, "2026-01-12")).rejects.toThrow("Only $70.00 is left");
    await expect(refundByHand(row, 5, "2025-12-09")).rejects.toThrow("before the gift");
    await expect(refundByHand(row, 5, "2099-01-01")).rejects.toThrow("future");
    await refundByHand(row, null, "2026-02-01");
    await expect(refundByHand(row, null, "2026-02-01")).rejects.toThrow("Nothing is left");
    expect([(await month(org, "december")).gifts, (await month(org, "january")).gifts, (await month(org, "february")).gifts]).toEqual([100, -30, -70]);

    const audit = await prisma.auditEvent.findMany({ where: { organizationId: org.id, action: "giving.refund_recorded" }, orderBy: { createdAt: "asc" } });
    expect(audit.map((event) => event.after)).toMatchObject([{ amountCents: 3000, refundedOn: "2026-01-12", refundedCentsBefore: 0 }, { amountCents: 7000, refundedCentsBefore: 3000 }]);

    const { updateContribution, voidContribution } = await import("@/lib/contribution-mutations");
    const actor = { userId: officer };
    expect(await updateContribution(org.id, actor, row.id, { amount: 5 })).toMatchObject({ ok: false, status: 409 });
    expect(await updateContribution(org.id, actor, row.id, { contributionDate: day("2026-01-01").toISOString() })).toMatchObject({ ok: false, status: 409 });
    expect(await updateContribution(org.id, actor, row.id, { amount: 100, notes: "A note is fine" })).toMatchObject({ ok: true });
    expect(await voidContribution(org.id, actor, row.id, {})).toMatchObject({ ok: false, status: 409 });

    await expect(refundByHand(await gift(org, 10, "2025-12-10", { contributorUserId: officer }), null, "2026-01-12")).rejects.toThrow("your own gift");
    await expect(refundByHand(await cardGift(org, 10, "2025-12-10"), null, "2026-01-12")).rejects.toThrow("paid by card");
    const other = await organization();
    await expect(refundByHand({ id: row.id, organizationId: other.id }, null, "2026-01-12")).rejects.toThrow("not found");
  });

  it("dues: a refund, a corrected entry and a rejected card refund each count when they happen", async () => {
    const org = await organization();
    const { applyProviderDuesRefund, correctDuesPayment } = await import("@/lib/dues-corrections");
    const pay = (amount: number, more: object = {}) => prisma.duesPayment.create({ data: { organizationId: org.id, memberId: org.member, amount, paymentDate: day("2025-12-10"), method: "CASH", ...more } });
    const actor = { userId: officer, userEmail: null, role: "ORG_OWNER" as const };
    const correct = (id: string, input: object) => correctDuesPayment(org.id, actor as never, id, { reason: "Fictional", requestKey: `dues-${++n}-${tag}`, returnedSoFar: 0, ...input } as never);
    const before = (await pay(100), await report(org, "DUES_PAYMENT_DETAIL", "december"));

    const refunded = await prisma.duesPayment.findFirstOrThrow({ where: { organizationId: org.id } });
    await correct(refunded.id, { kind: "REFUND", amount: 25, method: "CHECK", effectiveDate: "2026-01-09" });
    expect((await report(org, "DUES_PAYMENT_DETAIL", "december")).rows).toEqual(before.rows);
    expect([(await month(org, "december")).dues, (await month(org, "january")).dues]).toEqual([100, -25]);

    // 500 typed for 50: December keeps the 500 it was reported with; the 450 come off when it is noticed.
    const wrong = await pay(500);
    await correct(wrong.id, { kind: "REVERSAL", amount: 500, effectiveDate: "2026-02-04", replacement: { amount: 50, paymentDate: "2025-12-10", method: "CASH" } });
    expect([(await month(org, "december")).dues, (await month(org, "february")).dues]).toEqual([600, -450]);

    const card = await pay(70, { method: "STRIPE", providerPaymentIntentId: `pi_dues_${tag}` });
    const refund = { id: `re_dues_${tag}`, amountCents: 7000, at: new Date("2026-01-20T12:00:00Z") };
    expect(await applyProviderDuesRefund(card.id, { ...refund, status: "succeeded" })).toBe("APPLIED");
    expect(await applyProviderDuesRefund(card.id, { ...refund, status: "succeeded" })).toBe("DUPLICATE");
    expect((await month(org, "january")).dues).toBe(-95);
    expect(await applyProviderDuesRefund(card.id, { ...refund, status: "failed" })).toBe("WITHDRAWN");
    expect((await month(org, "january")).dues).toBe(-95);

    // Over all time both ways of counting agree.
    const { receivedDuesCents } = await import("@/lib/income");
    const all = await receivedDuesCents({ organizationId: org.id });
    expect(all).toBe((100 - 25 + 50 + 70) * 100);
    expect(await receivedDuesCents({ organizationId: org.id }, { timeZone: org.timezone })).toBe(all);
  });

  it("volunteer buyouts: the refund counts on its day, also while it is unsettled", async () => {
    const org = await organization();
    const { buyoutIncomeCents } = await import("@/lib/income");
    const household = await prisma.ptaHousehold.create({ data: { organizationId: org.id, displayName: "Example family", schoolYear: "2025-2026", orgMemberId: org.member } as never });
    const period = await prisma.ptaVolunteerRequirementPeriod.create({ data: { organizationId: org.id, name: "Year", periodType: "SCHOOL_YEAR", startsOn: day("2025-09-01"), endsOn: day("2026-06-30"), requiredMinutesDefault: 600, timezone: org.timezone } });
    const base = { organizationId: org.id, requirementPeriodId: period.id, householdId: household.id };
    const purchase = await prisma.ptaVolunteerBuyoutPurchase.create({
      data: { ...base, electionType: "FULL_BUYOUT", hoursElectedMinutes: 600, rateType: "FULL_BUYOUT", rateCents: 1000, baseAmountCents: 10000, totalCents: 10000, status: "COMPLETED", paymentMethod: "CASH", completedAt: day("2025-12-10") },
    });
    const original = await prisma.ptaVolunteerLedgerEntry.create({ data: { ...base, entryType: "PURCHASE", minutes: 600, amountCents: 10000, effectiveDate: day("2025-12-10"), sourceType: "buyoutPurchase", sourceId: purchase.id } });
    await prisma.ptaVolunteerBuyoutPurchase.update({ where: { id: purchase.id }, data: { refundedAmountCents: 4000, refundedMinutes: 240 } });
    const { postRefund } = await import("@/lib/labs/pta/volunteer-hours/corrections");
    const income = (name: string) => buyoutIncomeCents(org.id, { from: MONTHS[name][0], to: MONTHS[name][1], timeZone: org.timezone });
    expect(await buyoutIncomeCents(org.id, { timeZone: org.timezone })).toBe(6000);
    expect(await income("december")).toBe(10000);
    await prisma.$transaction((tx) => postRefund(purchase, { minutes: 240, cents: 4000, sourceId: `re_b_${tag}`, reason: "Fictional", userId: officer, at: new Date("2026-01-08T12:00:00Z") }, tx));
    expect(original.id).toBeTruthy();
    expect([await income("december"), await income("january")]).toEqual([10000, -4000]);
    expect(await buyoutIncomeCents(org.id, { timeZone: org.timezone })).toBe(6000);
  });

  it("a giver's statement is about the year's gifts, whenever they were refunded", async () => {
    const org = await organization();
    const row = await gift(org, 100, "2025-12-10");
    await refundByHand(row, 40, "2026-01-12");
    const { sumNetGifts, giftMoneySelect } = await import("@/lib/giving/net-gift");
    const { inDays } = await import("@/lib/calendar-dates");
    const ofYear = await prisma.contribution.findMany({ where: { organizationId: org.id, ...inDays("contributionDate", "2025-01-01", "2025-12-31", org.timezone) }, select: giftMoneySelect });
    expect(sumNetGifts(ofYear)).toBe(60);
    expect((await month(org, "december")).gifts).toBe(100);
  });

  describe("correcting a gift", () => {
    const correct = async (row: { id: string; organizationId: string }, corrected: object) =>
      (await import("@/lib/giving/offline")).correctOfflineContribution({ organizationId: row.organizationId, contributionId: row.id, reason: "Fictional", corrected, actorUserId: officer });
    const withFund = async () => {
      const org = await organization();
      return { org, fund: (await prisma.fund.create({ data: { organizationId: org.id, name: "General" } as never })).id };
    };
    it.each([["in full", [40, 60]], ["in part", [40]]])("a gift refunded %s can't be replaced, voided or changed: gift, refunds and reports stay", async (_, parts) => {
      const { org, fund } = await withFund();
      const row = await gift(org, 100, "2025-12-10", { fundId: fund });
      for (const [i, part] of parts.entries()) await refundByHand(row, part, `2026-01-${15 + 5 * i}`);
      const books = async () => [await month(org, "december"), await month(org, "january"), await prisma.contribution.findMany({ where: { organizationId: org.id } }), await prisma.contributionRefundEvent.findMany({ where: { organizationId: org.id }, orderBy: { id: "asc" } })];
      const before = await books();
      expect(before[0]).toEqual({ gifts: 100, dues: 0 });
      await expect(correct(row, { fundId: fund, amount: 5, method: "CASH", contributionDate: day("2025-12-10"), memberId: org.member })).rejects.toMatchObject({ status: 409 });
      const { updateContribution, voidContribution } = await import("@/lib/contribution-mutations");
      expect(await voidContribution(org.id, { userId: officer }, row.id, {})).toMatchObject({ ok: false, status: 409 });
      expect(await updateContribution(org.id, { userId: officer }, row.id, { amount: 5 })).toMatchObject({ ok: false, status: 409 });
      expect(await books()).toEqual(before);
    });
    it("a refund that the bank rejected is history too", async () => {
      const { org, fund } = await withFund();
      const row = await gift(org, 100, "2025-12-10", { fundId: fund });
      await prisma.contributionRefundEvent.create({ data: { organizationId: org.id, contributionId: row.id, providerRefundId: `re_${tag}_${++n}`, amountCents: 100, status: "failed", source: "test" } });
      await expect(correct(row, { amount: 5 })).rejects.toMatchObject({ status: 409 });
    });
    it("a refund and a correction at the same moment: one of them, never both", async () => {
      for (let round = 0; round < 8; round++) {
        const { org, fund } = await withFund();
        const row = await gift(org, 100, "2025-12-10", { fundId: fund });
        const [refund, correction] = await Promise.allSettled([refundByHand(row, 100, "2026-01-15"), correct(row, { amount: 5 })]);
        expect([refund.status, correction.status].sort()).toEqual(["fulfilled", "rejected"]);
        expect((await month(org, "december")).gifts).toBe(refund.status === "fulfilled" ? 100 : 5);
        expect((await month(org, "january")).gifts).toBe(refund.status === "fulfilled" ? -100 : 0);
      }
    });
    it("changes only what the officer changed: giver, day, fund, method, campaign and notes stay", async () => {
      const { org, fund } = await withFund();
      const other = await prisma.fund.create({ data: { organizationId: org.id, name: "Another" } as never });
      const campaign = await prisma.campaign.create({ data: { organizationId: org.id, name: "Fictional roof" } as never });
      const pledge = await prisma.pledge.create({ data: { organizationId: org.id, fundId: fund, memberId: org.member, pledgedAmount: 500, startDate: day("2025-01-01"), contributorUserId: officer } });
      const row = await gift(org, 100, "2025-12-10", { fundId: fund, campaignId: campaign.id, pledgeId: pledge.id, paymentMethod: "CHECK", notes: "Ref: 77 — for the roof", contributorUserId: officer, statementEligible: false, goodsServicesValue: 12 });
      const { replacement } = await correct(row, { amount: 90 });
      const kept = ["memberId", "contributorName", "contributionDate", "fundId", "campaignId", "pledgeId", "paymentMethod", "notes", "contributorUserId", "statementEligible", "goodsServicesValue", "anonymityMode", "source"] as const;
      expect(Object.fromEntries(kept.map((key) => [key, replacement[key]]))).toEqual({ ...Object.fromEntries(kept.map((key) => [key, row[key]])), contributorName: replacement.contributorName });
      expect(await prisma.contribution.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ correctedById: replacement.id, voidReason: "Fictional" });
      expect(replacement).toMatchObject({ correctionOfId: row.id, revisionNumber: 2 });
      expect((await month(org, "december")).gifts).toBe(90);
      // Another fund: the pledge belonged to the old one.
      expect((await correct(replacement, { fundId: other.id })).replacement).toMatchObject({ fundId: other.id, pledgeId: null, memberId: org.member });
      expect((await month(org, "december")).gifts).toBe(90);
    });
  });
});
