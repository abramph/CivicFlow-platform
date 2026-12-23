import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A gift by card at 8:30 pm on 31 December in New Jersey, against a real
 * database: it belongs to that year's statement and giving report and not to
 * the next year's, whatever clock the server runs on. The same for a gift that
 * an older version stored with its time.
 *
 *   DATABASE_URL="postgresql://…/<local test db>" HOA_RUN_DB_INTEGRATION_TEST=1 \
 *   npx vitest run src/lib/__tests__/gift-dates.integration.test.ts
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";
const NEW_YEARS_EVE = new Date("2027-01-01T01:30:00.000Z");

describe.skipIf(!RUN)("gifts around New Year — real database", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  const before = process.env.TZ;
  afterAll(async () => {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
    await prisma?.$disconnect();
  });
  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    ({ prisma } = await import("@/lib/prisma"));
  });

  describe.each(["UTC", "America/New_York", "Asia/Tokyo"])("on a server clock in %s", (zone) => {
    beforeEach(() => {
      process.env.TZ = zone;
    });

    it("count in the year they were given", async () => {
      const { recordGivingContribution } = await import("@/lib/giving/checkout");
      const { collectStatementData } = await import("@/lib/giving/statements");
      const { runGivingReport } = await import("@/lib/giving/reports");
      const tag = `gd${zone.replace(/\W/g, "").toLowerCase()}${Date.now().toString(36)}`;
      const organizationId = (await prisma.organization.create({ data: { slug: tag, name: "Fictional Church", primaryVertical: "CHURCH" } })).id;
      await prisma.orgSettings.create({ data: { organizationId, timezone: "America/New_York", contributionsEnabled: true } });
      const fundId = (await prisma.fund.create({ data: { organizationId, name: "General" } })).id;
      const memberId = (await prisma.orgMember.create({ data: { organizationId, firstName: "Robin", lastName: "Example" } })).id;

      const recorded = await recordGivingContribution({
        organizationId, memberId, fundId, programId: null, amountTotalCents: 4000, currency: "usd",
        providerPaymentIntentId: `pi_${tag}`, providerSessionId: `cs_${tag}`, stripeConnectedAccountId: `acct_${tag}`, paidAt: NEW_YEARS_EVE,
      } as Parameters<typeof recordGivingContribution>[0]);
      expect(recorded.outcome).toBe("RECORDED");
      const gift = await prisma.contribution.findFirstOrThrow({ where: { organizationId } });
      expect(gift.contributionDate.toISOString()).toBe("2026-12-31T12:00:00.000Z");
      // An older version stored the time itself.
      await prisma.contribution.create({
        data: { organizationId, memberId, fundId, amount: 2, totalChargedAmount: 2, source: "MANUAL", contributionDate: NEW_YEARS_EVE },
      });
      // Days that were typed: midnight and noon UTC, on both sides of New Year.
      for (const [day, amount] of [["2026-01-01T00:00:00.000Z", 300], ["2026-12-31T12:00:00.000Z", 500], ["2027-01-01T00:00:00.000Z", 7000], ["2027-01-01T12:00:00.000Z", 9000]] as const) {
        await prisma.contribution.create({ data: { organizationId, memberId, fundId, amount, totalChargedAmount: amount, source: "MANUAL", contributionDate: new Date(day) } });
      }

      const total = async (year: number) => {
        const { rows } = await collectStatementData(organizationId, { memberId }, year);
        return rows.reduce((sum, row) => sum + Number(row.amount), 0);
      };
      expect([await total(2026), await total(2027)]).toEqual([842, 16000]);

      const report = async (year: number) => (await runGivingReport(organizationId, "by-fund", { from: `${year}-01-01`, to: `${year + 1}-01-01` })).rows;
      expect(JSON.stringify(await report(2026))).toMatch(/842(?!\d)/);
      expect(JSON.stringify(await report(2027))).toMatch(/16,?000(?!\d)/);
    });
  });
});
