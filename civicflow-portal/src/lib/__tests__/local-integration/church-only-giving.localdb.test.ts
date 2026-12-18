import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * LOCAL, DATABASE-BACKED regression tests for the owner decision of
 * 2026-12-18: Giving is a church module. Real PostgreSQL (a disposable local
 * database), real giving code. No Stripe is called: every path tested here is
 * refused, or completes, before any Stripe request.
 *
 * Skipped unless LOCAL_DB_QUAL=1 and DATABASE_URL points at localhost.
 */

const url = process.env.DATABASE_URL ?? "";
const enabled = process.env.LOCAL_DB_QUAL === "1" && /@(localhost|127\.0\.0\.1):/.test(url);
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

const suite = enabled ? describe : describe.skip;
const NON_CHURCH = ["UNION", "PTA", "COMMUNITY", "HOA"] as const;

suite("Giving is for churches only — local database", () => {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  let prisma: any;
  let giving: typeof import("@/lib/giving/module");
  const run = `cg${Date.now()}`;
  let n = 0;
  let actor: { id: string };

  /** An organization whose stored settings say Giving is ON — as if they had
   * been switched on before the rule, or tampered with. */
  async function makeOrg(vertical: string, opts: { switchOn?: boolean } = {}) {
    const org = await prisma.organization.create({
      data: { name: `Fictional ${vertical} ${run}`, slug: `fictional-${vertical.toLowerCase()}-${run}-${++n}`, primaryVertical: vertical },
    });
    if (opts.switchOn !== false) {
      await prisma.orgSettings.create({
        data: { organizationId: org.id, contributionsEnabled: true, publicGivingEnabled: true, householdGivingEnabled: true },
      });
    }
    const fund = await prisma.fund.create({ data: { organizationId: org.id, name: "General Fund (fictional)", isPublic: true } });
    return { org, fund };
  }

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    giving = await import("@/lib/giving/module");
    actor = await prisma.user.create({
      data: { email: `staff-${run}@example.org`, displayName: "Staff Example", passwordHash: "not-a-real-hash", emailVerified: true },
    });
  });
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("a church with Giving switched on can use it: settings, one-time gift, recurring gift, public page", async () => {
    const { org, fund } = await makeOrg("CHURCH");
    const settings = await giving.getGivingSettings(org.id);
    expect(settings).toMatchObject({ givingAllowed: true, contributionsEnabled: true, publicGivingEnabled: true });
    await expect(giving.ensureContributionsEnabled(org.id)).resolves.toBeUndefined();

    const { validateGivingRequest } = await import("@/lib/giving/checkout");
    await expect(validateGivingRequest({ organizationId: org.id, fundId: fund.id, amount: 25 } as any)).resolves.toMatchObject({ amount: 25 });
    const { validateRecurringRequest } = await import("@/lib/giving/recurring");
    await expect(
      validateRecurringRequest({ organizationId: org.id, fundId: fund.id, amount: 25, frequency: "MONTHLY", contributorUserId: actor.id })
    ).resolves.toMatchObject({ amount: 25 });
    const { getPublicGivingPage } = await import("@/lib/giving/public-giving");
    expect(await getPublicGivingPage(org.slug)).not.toBeNull();
  });

  it("a church with Giving switched off is told to switch it on (unchanged behaviour)", async () => {
    const { org } = await makeOrg("CHURCH", { switchOn: false });
    await expect(giving.ensureContributionsEnabled(org.id)).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/not enabled/) });
  });

  for (const vertical of NON_CHURCH) {
    it(`${vertical}: every way of creating church giving is refused on the server, even with the stored switches on`, async () => {
      const { org, fund } = await makeOrg(vertical);
      const settings = await giving.getGivingSettings(org.id);
      expect(settings).toMatchObject({ givingAllowed: false, contributionsEnabled: false, publicGivingEnabled: false, householdGivingEnabled: false });

      const refused = { status: 403, message: giving.GIVING_CHURCH_ONLY_MESSAGE };
      await expect(giving.ensureContributionsEnabled(org.id)).rejects.toMatchObject(refused);

      const { validateGivingRequest } = await import("@/lib/giving/checkout");
      await expect(validateGivingRequest({ organizationId: org.id, fundId: fund.id, amount: 25 } as any)).rejects.toMatchObject(refused);
      const { validateRecurringRequest } = await import("@/lib/giving/recurring");
      await expect(
        validateRecurringRequest({ organizationId: org.id, fundId: fund.id, amount: 25, frequency: "MONTHLY", contributorUserId: actor.id })
      ).rejects.toMatchObject(refused);
      const { createFund } = await import("@/lib/giving/funds");
      await expect(createFund({ organizationId: org.id, name: "Building Fund", actorUserId: actor.id } as any)).rejects.toMatchObject(refused);
      const { recordOfflineContribution } = await import("@/lib/giving/offline");
      await expect(
        recordOfflineContribution({
          organizationId: org.id,
          fundId: fund.id,
          amount: 20,
          method: "CASH",
          contributionDate: new Date(),
          contributorName: "Fictional Giver",
          actorUserId: actor.id,
        })
      ).rejects.toMatchObject(refused);
      const { createPledge } = await import("@/lib/giving/pledges");
      await expect(createPledge({ organizationId: org.id, fundId: fund.id, amount: 100, actorUserId: actor.id } as any)).rejects.toMatchObject(refused);

      // The public giving page and its checkout do not exist for this type.
      const { getPublicGivingPage, validatePublicGivingRequest } = await import("@/lib/giving/public-giving");
      expect(await getPublicGivingPage(org.slug)).toBeNull();
      await expect(validatePublicGivingRequest({ slug: org.slug, fundId: fund.id, amount: 25 })).rejects.toMatchObject({ status: 404 });

      // Nothing was written.
      expect(await prisma.contribution.count({ where: { organizationId: org.id } })).toBe(0);
      expect(await prisma.fund.count({ where: { organizationId: org.id } })).toBe(1);
    });

    it(`${vertical}: the Giving switch cannot be turned on`, async () => {
      const { org } = await makeOrg(vertical, { switchOn: false });
      for (const flag of ["contributionsEnabled", "publicGivingEnabled", "householdGivingEnabled"] as const) {
        await expect(giving.setGivingSettings({ organizationId: org.id, [flag]: true, actorUserId: actor.id })).rejects.toMatchObject({
          status: 403,
        });
      }
      expect(await prisma.orgSettings.findUnique({ where: { organizationId: org.id } })).toBeNull();
    });

    it(`${vertical}: fundraising and event contributions keep working, and are not marked tax-deductible`, async () => {
      const { org } = await makeOrg(vertical);
      const campaign = await prisma.campaign.create({ data: { organizationId: org.id, name: "Fictional coat drive" } });
      const { createContribution } = await import("@/lib/contribution-mutations");
      const result = await createContribution(org.id, { userId: actor.id }, {
        campaignId: campaign.id,
        contributorName: "Fictional Supporter",
        amount: 40,
        contributionDate: new Date().toISOString(),
        paymentMethod: "CASH",
        source: "CAMPAIGN_PAGE",
      });
      expect(result.ok).toBe(true);
      const row = await prisma.contribution.findFirstOrThrow({ where: { organizationId: org.id, campaignId: campaign.id } });
      expect(row.fundId).toBeNull();
      expect(row.taxDeductibilityClassification).toBe("DEDUCTIBILITY_NOT_CONFIGURED");
    });
  }

  it("an organization of another type with giving records from before the rule keeps its history, unchanged, and can create nothing new", async () => {
    const { org, fund } = await makeOrg("COMMUNITY");
    const historical = await prisma.contribution.create({
      data: {
        organizationId: org.id,
        fundId: fund.id,
        amount: "30.00",
        contributionDate: new Date(Date.UTC(2026, 5, 1)),
        source: "MANUAL",
        contributorName: "Fictional Past Giver",
        contributionNumber: `CTR-${run}`,
      },
    });
    const before = JSON.stringify(historical);

    expect(await giving.hasGivingHistory(org.id)).toBe(true);
    await expect(giving.ensureGivingRecordsAccessible(org.id)).resolves.toBeUndefined();
    const { runGivingReport } = await import("@/lib/giving/reports");
    const report = await runGivingReport(org.id, "summary", { from: new Date(Date.UTC(2026, 0, 1)), to: new Date(Date.UTC(2027, 0, 1)) });
    expect(JSON.stringify(report)).toContain("30");
    // Creating is still refused.
    await expect(giving.ensureContributionsEnabled(org.id)).rejects.toMatchObject({ status: 403 });
    // The record itself is untouched: not deleted, not reclassified.
    const after = await prisma.contribution.findUniqueOrThrow({ where: { id: historical.id } });
    expect(JSON.stringify(after)).toBe(before);
  });

  it("an organization of another type without giving history cannot open the records either", async () => {
    const { org } = await makeOrg("UNION");
    expect(await giving.hasGivingHistory(org.id)).toBe(false);
    await expect(giving.ensureGivingRecordsAccessible(org.id)).rejects.toMatchObject({ status: 403 });
  });

  it("a later payment of a recurring gift set up before the rule is still recorded (history stays accurate)", async () => {
    const { org, fund } = await makeOrg("PTA");
    const subId = `sub_fictional_${run}`;
    const schedule = await prisma.recurringContributionSchedule.create({
      data: {
        organizationId: org.id,
        contributorUserId: actor.id,
        fundId: fund.id,
        amount: "15.00",
        frequency: "MONTHLY",
        status: "ACTIVE",
        providerSubscriptionId: subId,
      },
    });
    const { recordRecurringInvoicePaid } = await import("@/lib/giving/recurring");
    const result = await recordRecurringInvoicePaid({
      providerSubscriptionId: subId,
      providerInvoiceId: `in_fictional_${run}`,
      amountPaidCents: 1500,
      currency: "usd",
      periodEnd: null,
      paymentIntentId: null,
    });
    expect(result.outcome).not.toBe("REJECTED");
    expect(await prisma.contribution.count({ where: { recurringScheduleId: schedule.id } })).toBe(1);
  });

  it("one organization's type never opens another's: a church's fund cannot be used through a union", async () => {
    const church = await makeOrg("CHURCH");
    const union = await makeOrg("UNION");
    const { validateGivingRequest } = await import("@/lib/giving/checkout");
    await expect(
      validateGivingRequest({ organizationId: union.org.id, fundId: church.fund.id, amount: 10 } as any)
    ).rejects.toMatchObject({ status: 403 });
  });
});
