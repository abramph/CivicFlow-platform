import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Webhook-side regression tests: provider events that arrive for a schedule
 * that is already CANCELLED (for example because its contributor deleted
 * their account) must never bring it back to life.
 *
 * Integration note: pull request 210 stopped such a late subscription with
 * cancelSubscriptionLinkedToCancelledSchedule; the integrated branch keeps
 * fault 4's handling of the same case (stopClosedGift, decided by a
 * conditional update on the row as it is now). These tests check the same
 * four outcomes against the integrated code.
 */

const findFirstSchedule = vi.fn();
const findUniqueSchedule = vi.fn();
const updateSchedule = vi.fn().mockResolvedValue({});
// Conditional updates: { count } is 0 when the row no longer matches (a CANCELLED gift).
const updateManySchedule = vi.fn();
const findFirstContribution = vi.fn();
const createContribution = vi.fn();
const countContributions = vi.fn().mockResolvedValue(0);
const createAuditEvent = vi.fn().mockResolvedValue(undefined);

vi.mock("@/lib/prisma", () => ({
  prisma: {
    orgSettings: { findUnique: async () => ({ timezone: "America/New_York" }) },
    recurringContributionSchedule: {
      findFirst: (...a: unknown[]) => findFirstSchedule(...a),
      findUnique: (...a: unknown[]) => findUniqueSchedule(...a),
      update: (...a: unknown[]) => updateSchedule(...a),
      updateMany: (...a: unknown[]) => updateManySchedule(...a),
    },
    contribution: {
      findFirst: (...a: unknown[]) => findFirstContribution(...a),
      create: (...a: unknown[]) => createContribution(...a),
      count: (...a: unknown[]) => countContributions(...a),
    },
  },
}));
vi.mock("@/lib/audit", () => ({ createAuditEvent: (...a: unknown[]) => createAuditEvent(...a) }));

const stopClosedGift = vi.fn().mockResolvedValue(undefined);
const stopIfStillRunning = vi.fn().mockResolvedValue(undefined);
const finishIfWaiting = vi.fn().mockResolvedValue(false);
vi.mock("@/lib/giving/recurring-cancellation", () => ({
  stopClosedGift: (...a: unknown[]) => stopClosedGift(...a),
  stopIfStillRunning: (...a: unknown[]) => stopIfStillRunning(...a),
  finishIfWaiting: (...a: unknown[]) => finishIfWaiting(...a),
}));

/** What the database does with a conditional update: a row that is CANCELLED doesn't match `status: { not: "CANCELLED" }`. */
function rowIs(status: string) {
  updateManySchedule.mockImplementation(async (args: { where: { status?: unknown } }) => {
    const w = args.where.status as { not?: string } | string | undefined;
    const matches = w === undefined ? true : typeof w === "string" ? w === status : w.not !== status;
    return { count: matches ? 1 : 0 };
  });
}

import { linkScheduleFromCheckout, recordRecurringInvoicePaid } from "@/lib/giving/recurring";

beforeEach(() => {
  vi.clearAllMocks();
  createContribution.mockImplementation(async (args: { data: Record<string, unknown> }) => ({ id: "c1", ...args.data }));
});

describe("linkScheduleFromCheckout", () => {
  const cancelled = {
    id: "sch-1",
    organizationId: "org-1",
    contributorUserId: "u1",
    status: "CANCELLED",
    frequency: "MONTHLY",
    amount: 25,
    stripeConnectedAccountId: null,
  };

  it("a checkout completed after cancellation: the new subscription is cancelled at the provider and the schedule stays CANCELLED", async () => {
    findFirstSchedule.mockResolvedValueOnce(cancelled);
    findUniqueSchedule.mockResolvedValueOnce({ ...cancelled, providerSubscriptionId: null });
    rowIs("CANCELLED");

    const outcome = await linkScheduleFromCheckout({
      scheduleId: "sch-1",
      organizationId: "org-1",
      providerSubscriptionId: "sub_late",
      providerCustomerId: "cus_1",
      stripeConnectedAccountId: "acct_org1",
    });

    expect(outcome).toBe("LINKED");
    // Nothing turns the gift back on: no update writes ACTIVE over it.
    for (const [args] of [...updateSchedule.mock.calls, ...updateManySchedule.mock.calls] as [{ data: { status?: string } }][]) {
      expect(args.data.status).not.toBe("ACTIVE");
    }
    // The new subscription is stopped at Stripe, on the organization's own account.
    expect(stopClosedGift).toHaveBeenCalledWith(
      expect.objectContaining({ id: "sch-1", status: "CANCELLED" }),
      expect.objectContaining({ providerSubscriptionId: "sub_late", stripeConnectedAccountId: "acct_org1" })
    );
    // It is not announced as a newly started recurring gift.
    expect(createAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: "giving.recurring_started" }));
  });

  it("a normal checkout is unaffected: the schedule becomes ACTIVE and nothing is cancelled", async () => {
    findFirstSchedule.mockResolvedValueOnce({ ...cancelled, status: "PENDING_SETUP" });
    rowIs("PENDING_SETUP");

    await linkScheduleFromCheckout({
      scheduleId: "sch-1",
      organizationId: "org-1",
      providerSubscriptionId: "sub_1",
      providerCustomerId: "cus_1",
    });

    expect(updateManySchedule).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "ACTIVE" }) }));
    expect(stopClosedGift).not.toHaveBeenCalled();
    expect(createAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "giving.recurring_started" }));
  });
});

describe("recordRecurringInvoicePaid", () => {
  const base = {
    id: "sch-1",
    organizationId: "org-1",
    contributorUserId: "u1",
    memberId: null,
    fundId: "f1",
    contributionProgramId: null,
    pledgeId: null,
    amount: 25,
    currency: "USD",
    frequency: "MONTHLY",
    coverProcessingCosts: false,
    stripeConnectedAccountId: null,
    providerAccountContext: null,
    contributionProgram: null,
  };
  const invoice = {
    providerSubscriptionId: "sub_1",
    providerInvoiceId: "in_1",
    providerPaymentIntentId: "pi_1",
    amountPaidCents: 2500,
    currency: "usd",
    periodEnd: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
  };

  it("a payment arriving for a CANCELLED schedule is recorded but does not re-activate it or schedule a next date", async () => {
    findUniqueSchedule.mockResolvedValueOnce({ ...base, status: "CANCELLED" });
    findFirstContribution.mockResolvedValueOnce(null);
    rowIs("CANCELLED");

    const result = await recordRecurringInvoicePaid(invoice as never);

    expect(result).toMatchObject({ outcome: "RECORDED" });
    expect(createContribution).toHaveBeenCalledTimes(1);
    // The only schedule write is conditional and doesn't match a CANCELLED row.
    expect(updateSchedule).not.toHaveBeenCalled();
    const results = await Promise.all(updateManySchedule.mock.results.map((r) => r.value));
    expect(results.every((r: { count: number }) => r.count === 0)).toBe(true);
    // A cancelled gift still running at Stripe is stopped (fault 4).
    expect(stopIfStillRunning).toHaveBeenCalledWith("sch-1");
  });

  it("a payment for an open schedule still marks it ACTIVE with a next date", async () => {
    findUniqueSchedule.mockResolvedValueOnce({ ...base, status: "PAYMENT_FAILED" });
    findFirstContribution.mockResolvedValueOnce(null);
    rowIs("PAYMENT_FAILED");

    await recordRecurringInvoicePaid(invoice as never);

    const scheduleUpdate = updateManySchedule.mock.calls.at(-1)?.[0] as { data: Record<string, unknown> };
    expect(scheduleUpdate.data.status).toBe("ACTIVE");
    expect(scheduleUpdate.data.nextContributionDate).toBeInstanceOf(Date);
  });
});
