import { beforeEach, describe, expect, it, vi } from "vitest";

const findUniqueSmsSettings = vi.fn();
const findFirstSubscription = vi.fn();
const findUniqueOrganization = vi.fn();
const updateManySmsSettings = vi.fn().mockResolvedValue({ count: 1 });
const executeRaw = vi.fn();
const queryRaw = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    organizationSmsSettings: {
      findUnique: (...args: unknown[]) => findUniqueSmsSettings(...args),
      updateMany: (...args: unknown[]) => updateManySmsSettings(...args),
    },
    subscription: {
      findFirst: (...args: unknown[]) => findFirstSubscription(...args),
    },
    organization: {
      findUnique: (...args: unknown[]) => findUniqueOrganization(...args),
    },
    $executeRaw: (...args: unknown[]) => executeRaw(...args),
    $queryRaw: (...args: unknown[]) => queryRaw(...args),
  },
}));

const getPlatformSmsSettings = vi.fn();
vi.mock("@/lib/sms-credentials", () => ({
  getPlatformSmsSettings: (...args: unknown[]) => getPlatformSmsSettings(...args),
}));

import { getSmsEntitlement, releaseSmsAllowance, reserveSmsAllowance } from "@/lib/sms-entitlement";

describe("getSmsEntitlement", () => {
  beforeEach(() => {
    findUniqueSmsSettings.mockReset();
    findFirstSubscription.mockReset();
    findUniqueOrganization.mockReset();
    updateManySmsSettings.mockClear();
    getPlatformSmsSettings.mockReset();
    getPlatformSmsSettings.mockResolvedValue({ orgMessagingEnabled: true });
    // Default: a normal (non-exempt) organization.
    findUniqueOrganization.mockResolvedValue({ billingExempt: false });
  });

  it("denies every org when org messaging is disabled platform-wide", async () => {
    getPlatformSmsSettings.mockResolvedValue({ orgMessagingEnabled: false });
    findUniqueSmsSettings.mockResolvedValueOnce({ smsAddOnActive: true, smsMonthlyLimit: 1000, smsUsedThisPeriod: 0 });
    const result = await getSmsEntitlement("org-a");
    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/disabled platform-wide/);
    expect(result.code).toBe("PLATFORM_MESSAGING_DISABLED");
  });

  it("denies an org suspended by a platform administrator, even with an active subscription", async () => {
    findUniqueSmsSettings.mockResolvedValueOnce({
      smsAddOnActive: true,
      smsMonthlyLimit: 1000,
      smsUsedThisPeriod: 10,
      smsBillingPeriodEnd: new Date(Date.now() + 100_000),
      suspendedAt: new Date(),
    });
    findFirstSubscription.mockResolvedValueOnce({ status: "active" });
    const result = await getSmsEntitlement("org-a");
    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/suspended/);
    expect(result.code).toBe("SUSPENDED");
  });

  it("denies an organization with no SMS settings row at all", async () => {
    findUniqueSmsSettings.mockResolvedValueOnce(null);
    const result = await getSmsEntitlement("org-a");
    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/does not have the SMS add-on/);
    expect(result.code).toBe("ADD_ON_REQUIRED");
  });

  it("denies an organization whose add-on is inactive", async () => {
    findUniqueSmsSettings.mockResolvedValueOnce({
      smsAddOnActive: false,
      smsMonthlyLimit: 1000,
      smsUsedThisPeriod: 0,
      smsBillingPeriodEnd: new Date(Date.now() + 100_000),
    });
    const result = await getSmsEntitlement("org-a");
    expect(result.allowed).toBe(false);
  });

  it("deactivating the add-on removes the entitlement immediately — the check is recomputed live, never cached", async () => {
    const settingsRow = {
      smsAddOnActive: true,
      smsMonthlyLimit: 1000,
      smsUsedThisPeriod: 10,
      smsBillingPeriodEnd: new Date(Date.now() + 100_000),
    };
    findUniqueSmsSettings.mockResolvedValueOnce(settingsRow);
    findFirstSubscription.mockResolvedValue({ status: "active" });
    expect((await getSmsEntitlement("org-a")).allowed).toBe(true);

    findUniqueSmsSettings.mockResolvedValueOnce({ ...settingsRow, smsAddOnActive: false });
    expect((await getSmsEntitlement("org-a")).allowed).toBe(false);
  });

  it("allows a paid org with an active subscription and the add-on active", async () => {
    findUniqueSmsSettings.mockResolvedValueOnce({
      smsAddOnActive: true,
      smsMonthlyLimit: 1000,
      smsUsedThisPeriod: 10,
      smsBillingPeriodEnd: new Date(Date.now() + 100_000),
    });
    findFirstSubscription.mockResolvedValueOnce({ status: "active" });
    const result = await getSmsEntitlement("org-a");
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(990);
    // A successful entitlement carries no denial code.
    expect(result.code).toBeUndefined();
  });

  it("denies an org with the add-on active but a cancelled subscription", async () => {
    findUniqueSmsSettings.mockResolvedValueOnce({
      smsAddOnActive: true,
      smsMonthlyLimit: 1000,
      smsUsedThisPeriod: 10,
      smsBillingPeriodEnd: new Date(Date.now() + 100_000),
    });
    findFirstSubscription.mockResolvedValueOnce({ status: "cancelled" });
    const result = await getSmsEntitlement("org-a");
    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/not active/);
    expect(result.code).toBe("BILLING_REQUIRED");
  });

  it("allows an org with the add-on active and a past_due subscription within its grace period", async () => {
    findUniqueSmsSettings.mockResolvedValueOnce({
      smsAddOnActive: true,
      smsMonthlyLimit: 1000,
      smsUsedThisPeriod: 10,
      smsBillingPeriodEnd: new Date(Date.now() + 100_000),
    });
    findFirstSubscription.mockResolvedValueOnce({ status: "past_due", graceEndsAt: new Date(Date.now() + 86_400_000) });
    const result = await getSmsEntitlement("org-a");
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(990);
  });

  describe("billing-exempt organizations", () => {
    it("denies a billing-exempt org WITHOUT explicit SMS enrollment — exemption alone never grants SMS", async () => {
      findUniqueOrganization.mockResolvedValue({ billingExempt: true });
      findUniqueSmsSettings.mockResolvedValueOnce(null);
      const result = await getSmsEntitlement("org-exempt");
      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/does not have the SMS add-on/);
      // Exempt orgs get the distinct code so the mobile UX steers away from
      // billing (their add-on is enabled via super-admin enrollment).
      expect(result.code).toBe("ADD_ON_REQUIRED_EXEMPT");
    });

    it("a billing-exempt org with an inactive add-on also gets the exempt code (not the billing one)", async () => {
      findUniqueOrganization.mockResolvedValue({ billingExempt: true });
      findUniqueSmsSettings.mockResolvedValueOnce({ smsAddOnActive: false, smsMonthlyLimit: 1000, smsUsedThisPeriod: 0 });
      const result = await getSmsEntitlement("org-exempt");
      expect(result.allowed).toBe(false);
      expect(result.code).toBe("ADD_ON_REQUIRED_EXEMPT");
    });

    it("allows a billing-exempt org WITH explicit audited enrollment and no subscription — exemption satisfies only the base-billing prerequisite", async () => {
      findUniqueOrganization.mockResolvedValue({ billingExempt: true });
      findUniqueSmsSettings.mockResolvedValueOnce({
        smsAddOnActive: true,
        smsMonthlyLimit: 1000,
        smsUsedThisPeriod: 5,
        smsBillingPeriodEnd: new Date(Date.now() + 100_000),
      });
      findFirstSubscription.mockResolvedValueOnce(null);
      const result = await getSmsEntitlement("org-exempt");
      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(995);
    });

    it("removing billing exemption reconciles immediately: with no active subscription, the next check denies", async () => {
      const settingsRow = {
        smsAddOnActive: true,
        smsMonthlyLimit: 1000,
        smsUsedThisPeriod: 5,
        smsBillingPeriodEnd: new Date(Date.now() + 100_000),
      };
      findUniqueOrganization.mockResolvedValueOnce({ billingExempt: true });
      findUniqueSmsSettings.mockResolvedValueOnce(settingsRow);
      findFirstSubscription.mockResolvedValue(null);
      expect((await getSmsEntitlement("org-exempt")).allowed).toBe(true);

      findUniqueOrganization.mockResolvedValueOnce({ billingExempt: false });
      findUniqueSmsSettings.mockResolvedValueOnce(settingsRow);
      const revoked = await getSmsEntitlement("org-exempt");
      expect(revoked.allowed).toBe(false);
      expect(revoked.reason).toMatch(/not active/);
    });

    it("one org's exempt enrollment does not leak to another org — every lookup is keyed by the requested organizationId", async () => {
      findUniqueOrganization.mockResolvedValue({ billingExempt: true });
      findUniqueSmsSettings.mockResolvedValueOnce(null); // org-b has no enrollment of its own
      const result = await getSmsEntitlement("org-b");
      expect(result.allowed).toBe(false);
      expect(findUniqueSmsSettings).toHaveBeenCalledWith({ where: { organizationId: "org-b" } });
      expect(findUniqueOrganization).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "org-b" } })
      );
    });

    it("a deleted/unknown organization is denied even with an enrolled settings row (fail closed)", async () => {
      findUniqueOrganization.mockResolvedValue(null);
      findUniqueSmsSettings.mockResolvedValueOnce({
        smsAddOnActive: true,
        smsMonthlyLimit: 1000,
        smsUsedThisPeriod: 0,
        smsBillingPeriodEnd: new Date(Date.now() + 100_000),
      });
      findFirstSubscription.mockResolvedValueOnce(null);
      const result = await getSmsEntitlement("org-gone");
      expect(result.allowed).toBe(false);
    });
  });

  describe("monthly quota (SMS_OVERAGE_POLICY = hard_stop, owner-selected Option A)", () => {
    it("hard-stops at the monthly limit — no unbilled overage", async () => {
      findUniqueSmsSettings.mockResolvedValueOnce({
        smsAddOnActive: true,
        smsMonthlyLimit: 100,
        smsUsedThisPeriod: 150,
        smsBillingPeriodEnd: new Date(Date.now() + 100_000),
      });
      findFirstSubscription.mockResolvedValueOnce({ status: "active" });
      const result = await getSmsEntitlement("org-a");
      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/monthly SMS allowance/);
      expect(result.remaining).toBe(0);
      expect(result.code).toBe("ALLOWANCE_REACHED");
    });

    it("blocks exactly at the limit boundary (used === limit)", async () => {
      findUniqueSmsSettings.mockResolvedValueOnce({
        smsAddOnActive: true,
        smsMonthlyLimit: 100,
        smsUsedThisPeriod: 100,
        smsBillingPeriodEnd: new Date(Date.now() + 100_000),
      });
      findFirstSubscription.mockResolvedValueOnce({ status: "active" });
      const result = await getSmsEntitlement("org-a");
      expect(result.allowed).toBe(false);
    });
  });

  it("resets usage and rolls the billing period forward once it has elapsed — conditioned on the exact period it read, so concurrent rollovers cannot double-reset", async () => {
    const elapsedEnd = new Date(Date.now() - 1000);
    findUniqueSmsSettings.mockResolvedValueOnce({
      smsAddOnActive: true,
      smsMonthlyLimit: 1000,
      smsUsedThisPeriod: 500,
      smsBillingPeriodEnd: elapsedEnd, // already elapsed
    });
    findFirstSubscription.mockResolvedValueOnce({ status: "active" });
    const result = await getSmsEntitlement("org-a");
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(1000); // usage reset to 0
    expect(updateManySmsSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: "org-a", smsBillingPeriodEnd: elapsedEnd },
        data: expect.objectContaining({ smsUsedThisPeriod: 0 }),
      })
    );
  });

  it("BOUNDARY: losing the rollover CAS does NOT strand capacity — the loser refetches the winner's fresh usage instead of keeping the stale at-limit value", async () => {
    findUniqueSmsSettings.mockResolvedValueOnce({
      smsAddOnActive: true,
      smsMonthlyLimit: 1000,
      smsUsedThisPeriod: 1000, // stale pre-rollover reading, at the limit
      smsBillingPeriodEnd: new Date(Date.now() - 1000),
    });
    findFirstSubscription.mockResolvedValueOnce({ status: "active" });
    updateManySmsSettings.mockResolvedValueOnce({ count: 0 }); // another racer already rolled it
    // Refetch shows the winner's freshly reset counter.
    findUniqueSmsSettings.mockResolvedValueOnce({ smsUsedThisPeriod: 3 });

    const result = await getSmsEntitlement("org-a");

    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(997);
    expect(findUniqueSmsSettings).toHaveBeenCalledTimes(2);
  });

  it("fails closed if the post-CAS refetch finds no row (settings deleted mid-flight)", async () => {
    findUniqueSmsSettings.mockResolvedValueOnce({
      smsAddOnActive: true,
      smsMonthlyLimit: 1000,
      smsUsedThisPeriod: 1000,
      smsBillingPeriodEnd: new Date(Date.now() - 1000),
    });
    findFirstSubscription.mockResolvedValueOnce({ status: "active" });
    updateManySmsSettings.mockResolvedValueOnce({ count: 0 });
    findUniqueSmsSettings.mockResolvedValueOnce(null);

    const result = await getSmsEntitlement("org-a");

    // Falls back to the stale at-limit value → denied, never oversubscribed.
    expect(result.allowed).toBe(false);
  });
});

describe("reserveSmsAllowance / releaseSmsAllowance", () => {
  const periodStart = new Date("2026-09-01T00:00:00.000Z");
  const periodEnd = new Date("2026-10-01T00:00:00.000Z");

  beforeEach(() => {
    executeRaw.mockReset();
    queryRaw.mockReset();
  });

  it("returns a token naming the exact billing period charged when the atomic conditional UPDATE claims a row", async () => {
    queryRaw.mockResolvedValueOnce([{ periodStart, periodEnd }]);

    const reservation = await reserveSmsAllowance("org-a");

    expect(reservation).toEqual({ organizationId: "org-a", periodStart, periodEnd });
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("fails closed with null when the UPDATE matches no row (allowance exhausted or no settings row)", async () => {
    queryRaw.mockResolvedValueOnce([]);
    await expect(reserveSmsAllowance("org-a")).resolves.toBeNull();
  });

  it("release decrements against the token's organization AND exact period (guarded, single statement)", async () => {
    executeRaw.mockResolvedValueOnce(1);
    await releaseSmsAllowance({ organizationId: "org-a", periodStart, periodEnd });
    expect(executeRaw).toHaveBeenCalledTimes(1);
    // The tagged-template call carries the token's values as bind params —
    // org id, then the period bounds as timezone-agnostic epoch-ms bigints
    // (never raw Dates, whose binding shifts on non-UTC servers).
    const call = executeRaw.mock.calls[0];
    expect(call.slice(1)).toEqual(["org-a", BigInt(periodStart.getTime()), BigInt(periodEnd.getTime())]);
  });

  it("release binds NULL period bounds for a token from a legacy NULL-period row", async () => {
    executeRaw.mockResolvedValueOnce(0);
    await releaseSmsAllowance({ organizationId: "org-a", periodStart: null, periodEnd: null });
    const call = executeRaw.mock.calls[0];
    expect(call.slice(1)).toEqual(["org-a", null, null]);
  });
});
