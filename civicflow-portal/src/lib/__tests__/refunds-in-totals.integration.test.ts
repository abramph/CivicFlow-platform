import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * One definition of income everywhere, against a real database: money received,
 * less confirmed refunds and lost disputes, without voided entries. An open
 * dispute still counts. The figures are those of a readiness check in which
 * every page gave a different total.
 *
 *   DATABASE_URL="postgresql://…/<local test db>" HOA_RUN_DB_INTEGRATION_TEST=1 \
 *   npx vitest run src/lib/__tests__/refunds-in-totals.integration.test.ts
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";

const signedIn = vi.hoisted(() => ({ organizationId: "", userId: "", memberId: "" }));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
vi.mock("next-auth", async (original) => ({
  ...(await original<object>()),
  getServerSession: async () => ({ ...signedIn, role: "ORG_ADMIN", primaryVertical: "COMMUNITY", userEmail: "staff@example.test" }),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, getAll: () => [] }), headers: async () => new Headers() }));
vi.mock("next/navigation", async (original) => ({ ...(await original<object>()), useRouter: () => ({ refresh() {}, push() {} }) }));
vi.mock("@/lib/auth-guards", async (original) => ({
  ...(await original<object>()),
  requirePermission: async () => ({ organizationId: signedIn.organizationId, session: { userId: signedIn.userId, userEmail: "staff@example.test", primaryVertical: "COMMUNITY" }, can: () => true, role: "ORG_ADMIN" }),
}));

describe.skipIf(!RUN)("one income everywhere — real database", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  let report: (reportType: string) => Promise<{ rows: Record<string, unknown>[]; summary: { label: string; value: unknown }[] }>;
  const tag = `rit${Date.now().toString(36)}`;
  let org: string;
  let member: string;
  let campaign: string;
  let event: string;
  let pledge: string;
  const now = new Date();
  const params = (id: string) => ({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) }) as never;
  const page = async (load: Promise<{ default: unknown }>, props: unknown = { searchParams: Promise.resolve({}) }) =>
    JSON.stringify(await ((await load).default as (p: unknown) => Promise<unknown>)(props), (key, value) => (["type", "_owner", "_store"].includes(key) && typeof value !== "string" ? undefined : value));
  const stat = (html: string, label: string) => html.match(new RegExp(`"label":"${label}","value":("[^"]*"|[^,}]*)`))?.[1]?.replace(/"/g, "");
  const metric = (result: Awaited<ReturnType<typeof report>>, name: string) => result.rows.find((row) => row.Metric === name)?.Amount;
  const summary = (result: Awaited<ReturnType<typeof report>>, label: string) => result.summary.find((row) => row.label === label)?.value;

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    const { buildReport } = await import("@/lib/reports/report-builder");
    report = (reportType) => buildReport({ organizationId: org, reportType } as never) as never;
    const user = (await prisma.user.create({ data: { email: `${tag}@example.test`, passwordHash: "x" } })).id;
    org = (await prisma.organization.create({ data: { slug: tag, name: "Fictional Association", primaryVertical: "COMMUNITY", billingExempt: true } })).id;
    member = (await prisma.orgMember.create({ data: { organizationId: org, firstName: "Ann", lastName: "Example" } })).id;
    Object.assign(signedIn, { organizationId: org, userId: user, memberId: member });
    campaign = (await prisma.campaign.create({ data: { organizationId: org, name: "Garden", goal: 500, status: "active" } })).id;
    event = (await prisma.event.create({ data: { organizationId: org, title: "Fair", startAt: now } })).id;
    const fund = (await prisma.fund.create({ data: { organizationId: org, name: "General" } })).id;
    pledge = (await prisma.pledge.create({ data: { organizationId: org, memberId: member, contributorUserId: user, fundId: fund, campaignId: campaign, pledgedAmount: 500 } })).id;

    // Given 190, plus 15 voided: 80 refunded in full (with 2.62 of cost coverage), 20 lost in a dispute. Left: 90.
    const gifts: [number, object][] = [
      [80, { campaignId: campaign, totalChargedAmount: 82.62, refundedAmount: 82.62, refundedAt: now }],
      [20, { campaignId: campaign, providerDisputeStatus: "lost" }],
      [50, { campaignId: campaign, pledgeId: pledge }],
      [20, { campaignId: campaign, providerDisputeStatus: "needs_response" }],
      [20, { eventId: event }],
      [15, { campaignId: campaign, voidedAt: now }],
    ];
    for (const [amount, over] of gifts) {
      await prisma.contribution.create({ data: { organizationId: org, memberId: member, amount, contributionDate: now, paymentMethod: "CASH", ...over } });
    }
    await prisma.expenditure.create({ data: { organizationId: org, amount: 30, description: "Seeds", date: now } });
    await prisma.expenditure.create({ data: { organizationId: org, amount: 45, description: "Reversed reimbursement", date: now, voidedAt: now } });

    // Owed: 100 + 75. An overpaid charge (-50) and a waived one must not change that.
    const account = (await prisma.duesAccount.create({ data: { organizationId: org, name: "Yearly", memberId: member } })).id;
    const charge = (amountDue: number, amountPaid: number, status: "PENDING" | "PARTIAL" | "PAID" | "WAIVED" | "VOID") =>
      prisma.duesCharge.create({ data: { organizationId: org, memberId: member, duesAccountId: account, amountDue, amountPaid, status, dueDate: now } });
    await charge(100, 0, "PENDING");
    const partly = await charge(110, 25, "PARTIAL");
    await prisma.duesAdjustment.create({ data: { organizationId: org, memberId: member, duesChargeId: partly.id, adjustmentType: "CREDIT", amount: 10, reason: "Fictional credit" } });
    await charge(100, 150, "PAID");
    await charge(60, 0, "WAIVED");
    await charge(40, 0, "VOID");
    await prisma.duesPayment.create({ data: { organizationId: org, memberId: member, amount: 175, paymentDate: now, method: "CASH" } });
    await prisma.duesPayment.create({ data: { organizationId: org, memberId: member, amount: 33, paymentDate: now, method: "CASH", voidedAt: now } });
  });
  afterAll(() => prisma?.$disconnect());

  it("general financial report", async () => {
    const result = await report("GENERAL_FINANCIAL");
    expect(Object.fromEntries(result.rows.map((row) => [row.Metric, row.Amount]))).toMatchObject({
      "Total income": "$265.00",
      "Dues collected": "$175.00",
      "Campaign contributions": "$70.00",
      "Event revenue": "$20.00",
      Expenditures: "$30.00",
      "Net cash activity": "$235.00",
      "Outstanding dues (as of today)": "$175.00",
    });
    expect(metric(result, "Donations")).toBe("$0.00");
  });

  it("contribution, campaign, event, payer and expenditure reports", async () => {
    const contributions = await report("CONTRIBUTIONS");
    expect(summary(contributions, "Total contributions")).toBe("$90.00");
    const [gifts, returns] = [contributions.rows.filter((row) => row.Type === "Contribution"), contributions.rows.filter((row) => row.Type !== "Contribution")];
    expect(gifts.map((row) => row.Dispute).sort()).toEqual(["", "", "", "Lost", "Open"]);
    // The cost coverage that was refunded with the gift was never part of it.
    expect(returns.map((row) => [row.Type, row.Amount]).sort()).toEqual([["Lost dispute", "-$20.00"], ["Refund", "-$80.00"]]);
    const campaigns = await report("CAMPAIGNS");
    expect([summary(campaigns, "Raised"), campaigns.rows[0].Raised, campaigns.rows[0]["Contribution Count"]]).toEqual(["$70.00", "$70.00", 4]);
    expect((await report("EVENTS")).rows[0].Contributions).toBe("$20.00");
    expect(summary(await report("CAMPAIGN_PAYERS"), "Total raised")).toBe("$90.00");
    expect((await report("EXPENDITURES")).rows).toHaveLength(1);
  });

  it("contributions, campaign, event and member pages", async () => {
    const list = await page(import("@/app/contributions/page"));
    expect(stat(list, "Total Raised")).toBe("$90.00");
    expect(await page(import("@/app/campaigns/page"))).toContain("$70.00");
    const one = await page(import("@/app/campaigns/[id]/page"), params(campaign));
    expect(one).toContain("$70.00");
    expect(one).not.toContain("$165.00");
    expect(await page(import("@/app/events/[id]/page"), params(event))).toContain("$20.00");
    const person = await page(import("@/app/members/[id]/page"), params(member));
    expect(person).toContain("$90.00");
    expect(person).not.toContain("$205.00");
    expect(stat(person, "Outstanding")).toBe("$175.00");
  });

  it("the same dues outstanding on the dues page, in the summary and for the member", async () => {
    expect(stat(await page(import("@/app/dues/page")), "Outstanding")).toBe("$175.00");
    const { getMemberPaymentsFinancialSummary } = await import("@/lib/financial-summary");
    expect(await getMemberPaymentsFinancialSummary(org)).toEqual({ totalDuesCollectedCents: 17500, totalContributionsCents: 9000, duesOutstandingCents: 17500, duesCollected30dCents: 17500 });
  });

  it("portal dashboard", async () => {
    const dashboard = await page(import("@/app/(portal)/dashboard/page"));
    expect(stat(dashboard, "Total Contributions")).toBe("$90.00");
    expect(stat(dashboard, "[^\"]*Outstanding")).toBe("$175.00");
    expect(stat(dashboard, "Expenditures \\(YTD\\)")).toBe("$30.00");
    expect(stat(dashboard, "Ledger Total")).toBe("$235.00");
  });

  it("treasurer overview, PTA dashboard, giving dashboard, pledges", async () => {
    const { getFinanceSummary } = await import("@/lib/reimbursements");
    expect(await getFinanceSummary(org, null)).toMatchObject({ contributionsTotal: 90, duesTotal: 175, expendituresTotal: 30 });
    const { getPtaDashboardMetrics } = await import("@/lib/labs/pta/dashboard");
    expect((await getPtaDashboardMetrics(org, "2026-2027")).amountRaisedCents).toBe(9000);
    const { campaignPledgeTotals, pledgeProgress } = await import("@/lib/giving/pledges");
    await prisma.contribution.updateMany({ where: { pledgeId: pledge }, data: { refundedAmount: 10 } });
    expect(await pledgeProgress(org, pledge)).toBe(40);
    expect((await campaignPledgeTotals(org, campaign)).receivedTowardPledges).toBe(40);
    await prisma.contribution.updateMany({ where: { pledgeId: pledge }, data: { refundedAmount: null } });
  });

  it("totals per campaign add up to the whole", async () => {
    const { totalNetGifts, totalNetGiftsBy } = await import("@/lib/giving/gift-totals");
    expect(await totalNetGifts({ organizationId: org })).toBe(90);
    expect((await totalNetGiftsBy("campaignId", { organizationId: org, campaignId: { not: null } })).get(campaign)).toEqual({ amount: 70, count: 4 });
  });
});
