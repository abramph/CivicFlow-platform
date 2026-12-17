import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Webhook-side regression tests: provider events that arrive for a schedule
 * that is already CANCELLED (for example because its contributor deleted
 * their account) must never bring it back to life.
 */

const findFirstSchedule = vi.fn();
const findUniqueSchedule = vi.fn();
const updateSchedule = vi.fn().mockResolvedValue({});
const findFirstContribution = vi.fn();
const createContribution = vi.fn();
const countContributions = vi.fn().mockResolvedValue(0);
const createAuditEvent = vi.fn().mockResolvedValue(undefined);

vi.mock("@/lib/prisma", () => ({
  prisma: {
    recurringContributionSchedule: {
      findFirst: (...a: unknown[]) => findFirstSchedule(...a),
      findUnique: (...a: unknown[]) => findUniqueSchedule(...a),
      update: (...a: unknown[]) => updateSchedule(...a),
    },
    contribution: {
      findFirst: (...a: unknown[]) => findFirstContribution(...a),
      create: (...a: unknown[]) => createContribution(...a),
      count: (...a: unknown[]) => countContributions(...a),
    },
  },
}));
vi.mock("@/lib/audit", () => ({ createAuditEvent: (...a: unknown[]) => createAuditEvent(...a) }));

const cancelSubscriptionLinkedToCancelledSchedule = vi.fn().mockResolvedValue({ ok: true, providerState: "cancelled" });
vi.mock("@/lib/giving/recurring-account-deletion", () => ({
  cancelSubscriptionLinkedToCancelledSchedule: (...a: unknown[]) => cancelSubscriptionLinkedToCancelledSchedule(...a),
}));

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

    const outcome = await linkScheduleFromCheckout({
      scheduleId: "sch-1",
      organizationId: "org-1",
      providerSubscriptionId: "sub_late",
      providerCustomerId: "cus_1",
      stripeConnectedAccountId: "acct_org1",
    });

    expect(outcome).toBe("LINKED");
    expect(updateSchedule).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "CANCELLED", providerSubscriptionId: "sub_late" }) })
    );
    expect(cancelSubscriptionLinkedToCancelledSchedule).toHaveBeenCalledWith(
      expect.objectContaining({ id: "sch-1", providerSubscriptionId: "sub_late", stripeConnectedAccountId: "acct_org1" })
    );
    // It is not announced as a newly started recurring gift.
    expect(createAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: "giving.recurring_started" }));
  });

  it("a normal checkout is unaffected: the schedule becomes ACTIVE and nothing is cancelled", async () => {
    findFirstSchedule.mockResolvedValueOnce({ ...cancelled, status: "PENDING_SETUP" });

    await linkScheduleFromCheckout({
      scheduleId: "sch-1",
      organizationId: "org-1",
      providerSubscriptionId: "sub_1",
      providerCustomerId: "cus_1",
    });

    expect(updateSchedule).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "ACTIVE" }) }));
    expect(cancelSubscriptionLinkedToCancelledSchedule).not.toHaveBeenCalled();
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

    await recordRecurringInvoicePaid(invoice as never);

    const scheduleUpdate = updateSchedule.mock.calls.at(-1)?.[0] as { data: Record<string, unknown> };
    expect(scheduleUpdate.data.status).toBe("CANCELLED");
    expect(scheduleUpdate.data.nextContributionDate).toBeNull();
  });

  it("a payment for an open schedule still marks it ACTIVE with a next date", async () => {
    findUniqueSchedule.mockResolvedValueOnce({ ...base, status: "PAYMENT_FAILED" });
    findFirstContribution.mockResolvedValueOnce(null);

    await recordRecurringInvoicePaid(invoice as never);

    const scheduleUpdate = updateSchedule.mock.calls.at(-1)?.[0] as { data: Record<string, unknown> };
    expect(scheduleUpdate.data.status).toBe("ACTIVE");
    expect(scheduleUpdate.data.nextContributionDate).toBeInstanceOf(Date);
  });
});
