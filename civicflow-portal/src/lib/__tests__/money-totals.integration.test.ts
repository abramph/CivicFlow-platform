import { inflateSync } from "node:zlib";
import ExcelJS from "exceljs";
import { PDFArray, PDFDocument, PDFRawStream, type PDFObject } from "pdf-lib";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement, type ReactNode } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OrganizationTime } from "@/components/OrganizationTime";

/**
 * One made-up ledger, added up here by hand, and every place that shows its
 * totals: screens, reports, CSV, XLSX and PDF. Real database, no real people.
 *
 * Skipped by default. Run with DATABASE_URL (a local test database) and
 * HOA_RUN_DB_INTEGRATION_TEST=1.
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";

const state = vi.hoisted(() => ({ session: null as null | Record<string, unknown> }));
vi.mock("next-auth", async (original) => ({ ...(await original<object>()), getServerSession: async () => state.session }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<object>()),
  useRouter: () => ({ push() {}, refresh() {} }), usePathname: () => "/", useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));

const TIME_ZONE = "America/New_York";
const usd = (cents: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
const text = (node: ReactNode) =>
  renderToStaticMarkup(createElement(OrganizationTime, { timeZone: TIME_ZONE } as never, node)).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

/** The words on the pages of a PDF, as a reader sees them. */
async function pdfText(bytes: Uint8Array): Promise<string> {
  const pdf = await PDFDocument.load(bytes);
  const read = (object: PDFObject | undefined): string => {
    if (object instanceof PDFArray) return object.asArray().map((ref) => read(pdf.context.lookup(ref))).join("\n");
    if (!(object instanceof PDFRawStream)) return "";
    return inflateSync(object.contents).toString("latin1");
  };
  return pdf.getPages().map((page) => read(page.node.Contents())).join("\n")
    .replace(/<([0-9A-Fa-f]*)> Tj/g, (_, hex: string) => `\n${Buffer.from(hex, "hex").toString("latin1")}\n`);
}

describe.skipIf(!RUN)("every total comes from the same ledger", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  let organizationId = "";
  let userId = "";
  let householdId = "";
  let memberId = "";
  let campaignId = "";
  const year = Number(new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric" }).format(new Date()));

  // cents, and how much of it went back
  const dues: { at: string; cents: number; back?: number; voided?: boolean; method: "CASH" | "CHECK" }[] = [
    ...Array.from({ length: 60 }, (_, i) => ({ at: `${year}-01-${String(1 + (i % 9)).padStart(2, "0")}T12:00:00.000Z`, cents: 1001 + i, method: "CASH" as const })),
    { at: `${year}-01-01T00:00:00.000Z`, cents: 5000, back: 5000, method: "CHECK" },
    { at: `${year}-01-02T12:00:00.000Z`, cents: 7510, back: 2505, method: "CHECK" },
    { at: `${year}-01-03T12:00:00.000Z`, cents: 9999, voided: true, method: "CHECK" },
    // The last evening of the year before, on the organization's clock.
    { at: `${year}-01-01T01:30:00.000Z`, cents: 3100, method: "CASH" },
    { at: `${year - 1}-12-31T00:00:00.000Z`, cents: 4200, method: "CASH" },
  ];
  const gifts: { at: string; cents: number; back?: number; dispute?: string; voided?: boolean; campaign?: boolean }[] = [
    { at: `${year}-01-05T12:00:00.000Z`, cents: 12000, campaign: true },
    { at: `${year}-01-06T00:00:00.000Z`, cents: 8000, back: 3000, campaign: true },
    { at: `${year}-01-07T12:00:00.000Z`, cents: 4000, dispute: "lost" },
    { at: `${year}-01-07T12:00:00.000Z`, cents: 2000, voided: true },
    { at: `${year - 1}-12-31T12:00:00.000Z`, cents: 6600 },
  ];
  const buyouts = [{ at: `${year}-01-08T15:00:00.000Z`, cents: 9000, back: 1500 }, { at: `${year}-01-01T02:00:00.000Z`, cents: 700, back: 0 }];
  const spent = [{ at: `${year}-01-09T12:00:00.000Z`, cents: 5150 }, { at: `${year - 1}-12-31T12:00:00.000Z`, cents: 900 }];

  /** The organization's year, worked out here without the application's helpers. */
  const yearOf = (at: string) => {
    if (/T(00:00:00\.000|12:00:00\.000|23:59:59\.999)Z$/.test(at)) return Number(at.slice(0, 4));
    return Number(new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric" }).format(new Date(at)));
  };
  const add = (rows: { at: string; cents: number; back?: number; dispute?: string; voided?: boolean }[], only?: number) =>
    rows.filter((row) => !row.voided && row.dispute !== "lost" && (!only || yearOf(row.at) === only)).reduce((sum, row) => sum + row.cents - (row.back ?? 0), 0);
  const duesYear = add(dues, year), giftsYear = add(gifts, year), buyoutYear = add(buyouts, year), spentYear = add(spent, year);
  const incomeYear = duesYear + giftsYear + buyoutYear;
  const incomeAll = add(dues) + add(gifts) + add(buyouts);
  const range = { startDate: `${year}-01-01`, endDate: `${year}-12-31` };

  beforeAll(async () => {
    prisma = (await import("@/lib/prisma")).prisma;
    const stamp = `${Date.now()}`;
    organizationId = (await prisma.organization.create({ data: { slug: `totals-${stamp}`, name: "Totals PTA", billingExempt: true, primaryVertical: "PTA" } })).id;
    await prisma.orgSettings.create({ data: { organizationId, timezone: TIME_ZONE, fiscalYearStart: 1 } });
    // The label of a school year must not decide which money the Treasurer sees.
    await prisma.ptaProfile.create({ data: { organizationId, schoolOrPtaName: "Totals PTA", currentSchoolYear: `${year - 1}-${year}` } });
    userId = (await prisma.user.create({ data: { email: `totals-${stamp}@example.test`, passwordHash: "x" } })).id;
    await prisma.organizationMembership.create({ data: { userId, organizationId, role: "ORG_OWNER", status: "active" } });
    state.session = { userId, userEmail: `totals-${stamp}@example.test`, organizationId, activeOrganizationId: organizationId, role: "ORG_OWNER", user: { id: userId } };
    memberId = (await prisma.orgMember.create({ data: { organizationId, firstName: "Robin", lastName: "Fictional" } })).id;
    householdId = (await prisma.ptaHousehold.create({ data: { organizationId, displayName: "Fictional family", schoolYear: `${year}`, orgMemberId: memberId } })).id;
    campaignId = (await prisma.campaign.create({ data: { organizationId, name: "Book drive", status: "active" } })).id;
    await prisma.duesPayment.createMany({
      data: dues.map((row) => ({ organizationId, memberId, amount: row.cents / 100, returnedAmount: (row.back ?? 0) / 100, paymentDate: new Date(row.at), method: row.method, allocationsRecorded: true, voidedAt: row.voided ? new Date() : null })),
    });
    for (const payment of await prisma.duesPayment.findMany({ where: { organizationId, returnedAmount: { gt: 0 } } })) {
      await prisma.duesPaymentCorrection.create({ data: { organizationId, memberId, duesPaymentId: payment.id, kind: "REFUND", amount: payment.returnedAmount, reason: "Fictional", effectiveDate: payment.paymentDate } });
    }
    await prisma.contribution.createMany({
      data: gifts.map((row) => ({ organizationId, memberId, campaignId: row.campaign ? campaignId : null, amount: row.cents / 100, refundedAmount: (row.back ?? 0) / 100, providerDisputeStatus: row.dispute ?? null, contributionDate: new Date(row.at), source: "MANUAL", paymentMethod: "CASH", voidedAt: row.voided ? new Date() : null })),
    });
    const period = await prisma.ptaVolunteerRequirementPeriod.create({ data: { organizationId, name: "Year", periodType: "SCHOOL_YEAR", startsOn: new Date(`${year}-01-01T12:00:00Z`), endsOn: new Date(`${year}-12-31T12:00:00Z`), timezone: TIME_ZONE, requiredMinutesDefault: 600 } });
    await prisma.ptaVolunteerBuyoutPurchase.createMany({
      data: buyouts.map((row) => ({ organizationId, requirementPeriodId: period.id, householdId, electionType: "PARTIAL_BUYOUT", hoursElectedMinutes: 60, rateType: "FULL_BUYOUT", rateCents: row.cents, baseAmountCents: row.cents, totalCents: row.cents, refundedAmountCents: row.back, status: "COMPLETED", paymentMethod: "CASH", completedAt: new Date(row.at) })),
    });
    await prisma.expenditure.createMany({ data: spent.map((row) => ({ organizationId, description: "Paper", category: "Supplies", amount: row.cents / 100, date: new Date(row.at) })) });
  });
  afterAll(async () => {
    if (!prisma) return;
    await prisma.ptaVolunteerBuyoutPurchase.deleteMany({ where: { organizationId } });
    await prisma.organization.delete({ where: { id: organizationId } });
    await prisma.user.delete({ where: { id: userId } });
    await prisma.$disconnect();
  });

  const report = async (reportType: string, extra: object = {}) =>
    (await import("@/lib/reports/report-builder")).buildReport({ organizationId, reportType: reportType as never, ...range, ...extra });
  const summaryOf = (data: { summary: { label: string; value: unknown }[] }) => Object.fromEntries(data.summary.map((item) => [item.label, item.value]));

  it("the Treasurer overview shows this year's dues, gifts and buyouts", async () => {
    const { default: Page } = await import("@/app/labs/pta/finance/overview/page");
    const shown = text(await Page());
    for (const cents of [incomeYear, duesYear, giftsYear, buyoutYear, spentYear, incomeYear - spentYear]) expect(shown).toContain(usd(cents));
    expect(shown).toContain(`Jan 1, ${year} to Dec 31, ${year}`);
  });

  it("the dashboard, dues, contributions, campaign and household pages agree", async () => {
    const dashboard = text(await (await import("@/app/(portal)/dashboard/page")).default());
    expect(dashboard).toContain(usd(add(dues)));
    expect(dashboard).toContain(usd(add(gifts)));
    expect(dashboard).toContain(usd(incomeAll - add(spent)));
    for (const method of ["CASH", "CHECK"] as const) expect(dashboard).toContain(usd(add(dues.filter((row) => row.method === method))));
    expect(text(await (await import("@/app/dues/page")).default())).toContain(usd(add(dues)));
    expect(text(await (await import("@/app/contributions/page")).default())).toContain(usd(add(gifts)));
    expect(text(await (await import("@/app/campaigns/page")).default())).toContain(usd(add(gifts.filter((row) => row.campaign))));
    const household = text(await (await import("@/app/labs/pta/households/[householdId]/page")).default({ params: Promise.resolve({ householdId }) }));
    expect(household).toContain(usd(add(dues)));
    const { getMemberPaymentsFinancialSummary } = await import("@/lib/financial-summary");
    expect(await getMemberPaymentsFinancialSummary(organizationId)).toMatchObject({ totalDuesCollectedCents: add(dues), totalContributionsCents: add(gifts) });
  });

  it("the Report Center page shows the whole report's totals, not those of its first 50 rows", async () => {
    const { default: Page } = await import("@/app/reports/page");
    const page = async (reportType: string) => text(await Page({ searchParams: Promise.resolve({ reportType, ...range }) }));
    const detail = await page("DUES_PAYMENT_DETAIL");
    expect(detail).toContain(usd(duesYear));
    expect(detail).toContain(`Jan 1, ${year} - Dec 31, ${year}`);
    const general = await page("GENERAL_FINANCIAL");
    for (const cents of [incomeYear, duesYear, buyoutYear, spentYear]) expect(general).toContain(usd(cents));
    expect(await page("CONTRIBUTIONS")).toContain(usd(giftsYear));
  });

  it("CSV, XLSX and PDF hold the same figures and the same range", async () => {
    const { exportReport } = await import("@/lib/reports/exporters");
    for (const [type, cents] of [["GENERAL_FINANCIAL", incomeYear], ["DUES_PAYMENT_DETAIL", duesYear], ["MONTHLY_DUES_COLLECTION", duesYear], ["CONTRIBUTIONS", giftsYear]] as const) {
      const data = await report(type);
      const dates = `Jan 1, ${year} - Dec 31, ${year}`;
      const csv = (await exportReport(data, "csv", "Totals PTA")).toString("utf8");
      expect(csv).toContain(usd(cents));
      expect(csv).toContain(dates);

      const book = new ExcelJS.Workbook();
      await book.xlsx.load((await exportReport(data, "xlsx", "Totals PTA")) as never);
      const cells: string[] = [];
      book.worksheets[0].eachRow((row) => row.eachCell((cell) => cells.push(String(cell.value))));
      expect(cells).toContain(usd(cents));
      expect(cells).toContain(dates);
      expect(book.worksheets[0].actualRowCount).toBe(5 + data.summary.length - 1 + data.rows.length);

      const pdf = await pdfText(await exportReport(data, "pdf", "Totals PTA"));
      expect(pdf).toContain(usd(cents));
      expect(pdf).toContain(dates);
    }
  });

  it("the rows of a file add up to its total, with refunds and reversals in them", async () => {
    const data = await report("DUES_PAYMENT_DETAIL");
    const cents = (value: unknown) => Math.round(Number(String(value).replace(/[$,]/g, "")) * 100);
    expect(data.rows.reduce((sum, row) => sum + cents(row.Amount), 0)).toBe(duesYear);
    expect(data.rows.filter((row) => row.Type === "Refund").map((row) => row.Amount).sort()).toEqual(["-$25.05", "-$50.00"]);
    expect(summaryOf(await report("DUES_PAYMENT_DETAIL", { limit: 50 }))).toEqual(summaryOf(data));
  });

  it("monthly dues are grouped by the organization's month", async () => {
    const data = await report("MONTHLY_DUES_COLLECTION", { startDate: null, endDate: null });
    expect(data.rows.map((row) => [row.Month, row["Dues Collected"]])).toEqual([
      [`January ${year}`, usd(duesYear)],
      [`December ${year - 1}`, usd(add(dues, year - 1))],
    ]);
  });

  it("somebody who owes and has paid nothing is not current on dues", async () => {
    const account = async (name: string) => {
      const row = await prisma.orgMember.create({ data: { organizationId, firstName: name, lastName: "Fictional" } });
      return { memberId: row.id as string, duesAccountId: (await prisma.duesAccount.create({ data: { organizationId, memberId: row.id, name: "Dues", frequency: "annual" } })).id as string };
    };
    const far = new Date(Date.now() + 200 * 86_400_000), past = new Date(Date.now() - 200 * 86_400_000);
    const charge = (who: object, dueDate: Date, paid = 0) => prisma.duesCharge.create({ data: { organizationId, ...who, amountDue: 25, amountPaid: paid, status: paid ? "PARTIAL" : "PENDING", dueDate } });
    const pays = (memberId: string, returned = 0) => prisma.duesPayment.create({ data: { organizationId, memberId, amount: 10, returnedAmount: returned, paymentDate: past, method: "CASH", allocationsRecorded: true } });
    const [never, reversed, later, overdue, nothing] = await Promise.all(["Never", "Reversed", "Later", "Overdue", "Nothing"].map(account));
    await charge(never, far);
    await charge(reversed, far); await pays(reversed.memberId, 10);
    await charge(later, far, 10); await pays(later.memberId);
    await charge(overdue, past, 10); await pays(overdue.memberId);
    const { rows } = await report("DUES_CURRENT_MEMBERS");
    const names = rows.map((row) => JSON.stringify(row));
    for (const name of ["Later", "Nothing", "Robin"]) expect(names.some((row) => row.includes(name)), name).toBe(true);
    for (const name of ["Never", "Reversed", "Overdue"]) expect(names.some((row) => row.includes(name)), name).toBe(false);
    expect(nothing.memberId).toBeTruthy();
  });
});
