import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression suite for: "recurring gifts keep charging after the account that
 * created them is deleted". Stripe is a mock throughout — no network, no key.
 */

const findManySchedules = vi.fn();
const updateSchedule = vi.fn().mockResolvedValue({});
const saasSubscription = vi.hoisted(() => ({ update: vi.fn(), updateMany: vi.fn(), delete: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn() }));
const createAuditEvent = vi.fn().mockResolvedValue(undefined);

// Each organization's own connected Stripe account.
const ownAccounts: Record<string, string> = { "org-a": "acct_orgA", "org-b": "acct_orgB" };
vi.mock("@/lib/prisma", () => ({
  prisma: {
    organizationStripeAccount: {
      findFirst: async ({ where }: { where: { organizationId: string; stripeAccountId: string } }) =>
        ownAccounts[where.organizationId] === where.stripeAccountId ? { id: `osa-${where.organizationId}` } : null,
    },
    recurringContributionSchedule: {
      findMany: (...a: unknown[]) => findManySchedules(...a),
      update: (...a: unknown[]) => updateSchedule(...a),
    },
    // The ORGANIZATION's Unestra plan. Present only so the tests can prove it
    // is never written to.
    subscription: saasSubscription,
  },
}));
vi.mock("@/lib/audit", () => ({ createAuditEvent: (...a: unknown[]) => createAuditEvent(...a) }));

const cancel = vi.fn();
const retrieve = vi.fn();
const getStripeForSchedule = vi.fn();
vi.mock("@/lib/giving/recurring-self-service", () => ({
  getStripeForSchedule: (...a: unknown[]) => getStripeForSchedule(...a),
}));

const findUnlinkedSubscription = vi.fn();
const stopUnpaidRenewalsOf = vi.fn();
vi.mock("@/lib/giving/recurring-cancellation", () => ({
  findUnlinkedSubscription: (...a: unknown[]) => findUnlinkedSubscription(...a),
  stopUnpaidRenewalsOf: (...a: unknown[]) => stopUnpaidRenewalsOf(...a),
}));

import {
  cancelRecurringGiftsForAccountDeletion,
  cancelSubscriptionAtProvider,
  cancelSubscriptionLinkedToCancelledSchedule,
  listRecurringGiftsAffectedByDeletion,
  OPEN_RECURRING_STATUSES,
} from "@/lib/giving/recurring-account-deletion";

function schedule(overrides: Record<string, unknown> = {}) {
  return {
    id: "sch-1",
    organizationId: "org-a",
    contributorUserId: "user-1",
    amount: 25,
    currency: "USD",
    frequency: "MONTHLY",
    status: "ACTIVE",
    providerSubscriptionId: "sub_1",
    stripeConnectedAccountId: "acct_orgA",
    fund: { name: "General Fund" },
    organization: { name: "Org A" },
    ...overrides,
  };
}

function stripeError(code: string, statusCode = 400) {
  return Object.assign(new Error(code), { code, statusCode });
}

beforeEach(() => {
  vi.clearAllMocks();
  findUnlinkedSubscription.mockResolvedValue({ failure: null });
  stopUnpaidRenewalsOf.mockResolvedValue(undefined);
  getStripeForSchedule.mockImplementation(async (s: { stripeConnectedAccountId: string | null }) => ({
    stripe: { subscriptions: { cancel, retrieve } },
    stripeAccountOptions: s.stripeConnectedAccountId ? { stripeAccount: s.stripeConnectedAccountId } : undefined,
  }));
  cancel.mockResolvedValue({ status: "canceled" });
});

describe("scope: only the deleting person's own recurring gifts", () => {
  it("selects schedules by contributorUserId and open status only", async () => {
    findManySchedules.mockResolvedValueOnce([]);
    await cancelRecurringGiftsForAccountDeletion("user-1");
    expect(findManySchedules).toHaveBeenCalledWith(
      expect.objectContaining({ where: { contributorUserId: "user-1", status: { in: OPEN_RECURRING_STATUSES } } })
    );
    expect(OPEN_RECURRING_STATUSES).not.toContain("CANCELLED");
    expect(OPEN_RECURRING_STATUSES).not.toContain("COMPLETED");
    // A paused gift still has a live subscription and must be included.
    expect(OPEN_RECURRING_STATUSES).toContain("PAUSED");
    expect(OPEN_RECURRING_STATUSES).toContain("PAYMENT_FAILED");
  });

  it("never writes to the organization's Unestra subscription", async () => {
    findManySchedules.mockResolvedValueOnce([schedule(), schedule({ id: "sch-2", providerSubscriptionId: "sub_2" })]);
    await cancelRecurringGiftsForAccountDeletion("user-1");
    for (const fn of Object.values(saasSubscription)) expect(fn).not.toHaveBeenCalled();
  });

  it("cancels each subscription in its OWN connected-account context", async () => {
    findManySchedules.mockResolvedValueOnce([
      schedule({ id: "sch-a", providerSubscriptionId: "sub_a", stripeConnectedAccountId: "acct_orgA" }),
      schedule({ id: "sch-b", providerSubscriptionId: "sub_b", stripeConnectedAccountId: "acct_orgB", organizationId: "org-b" }),
      schedule({ id: "sch-legacy", providerSubscriptionId: "sub_legacy", stripeConnectedAccountId: null }),
    ]);
    await cancelRecurringGiftsForAccountDeletion("user-1");
    expect(cancel).toHaveBeenNthCalledWith(1, "sub_a", { stripeAccount: "acct_orgA" });
    expect(cancel).toHaveBeenNthCalledWith(2, "sub_b", { stripeAccount: "acct_orgB" });
    expect(cancel).toHaveBeenNthCalledWith(3, "sub_legacy", undefined);
  });
});

describe("successful cancellation", () => {
  it("cancels at the provider first, then marks the schedule cancelled with the account-deletion reason, and audits it", async () => {
    const order: string[] = [];
    cancel.mockImplementationOnce(async () => {
      order.push("provider");
      return { status: "canceled" };
    });
    updateSchedule.mockImplementationOnce(async () => {
      order.push("local");
      return {};
    });
    findManySchedules.mockResolvedValueOnce([schedule()]);

    const result = await cancelRecurringGiftsForAccountDeletion("user-1");

    expect(order).toEqual(["provider", "local"]);
    expect(updateSchedule).toHaveBeenCalledWith({
      where: { id: "sch-1" },
      data: expect.objectContaining({ status: "CANCELLED", cancelReason: "account_deleted", nextContributionDate: null }),
    });
    expect(result.failed).toEqual([]);
    expect(result.cancelled).toEqual([expect.objectContaining({ scheduleId: "sch-1", providerState: "cancelled" })]);
    expect(createAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-a",
        actorUserId: "user-1",
        action: "giving.recurring_cancelled",
        entityId: "sch-1",
        metadata: expect.objectContaining({ via: "account_deletion", providerState: "cancelled", previousStatus: "ACTIVE" }),
      })
    );
  });

  it("handles multiple recurring gifts across organizations", async () => {
    findManySchedules.mockResolvedValueOnce([
      schedule({ id: "sch-1", providerSubscriptionId: "sub_1" }),
      schedule({ id: "sch-2", providerSubscriptionId: "sub_2", organizationId: "org-b", stripeConnectedAccountId: "acct_orgB", organization: { name: "Org B" } }),
      schedule({ id: "sch-3", providerSubscriptionId: "sub_3", status: "PAUSED" }),
    ]);
    const result = await cancelRecurringGiftsForAccountDeletion("user-1");
    expect(cancel).toHaveBeenCalledTimes(3);
    expect(result.cancelled.map((g) => g.scheduleId)).toEqual(["sch-1", "sch-2", "sch-3"]);
    expect(updateSchedule).toHaveBeenCalledTimes(3);
  });

  it("closes a never-completed checkout (no subscription yet) without calling the provider", async () => {
    findManySchedules.mockResolvedValueOnce([schedule({ status: "PENDING_SETUP", providerSubscriptionId: null })]);
    const result = await cancelRecurringGiftsForAccountDeletion("user-1");
    expect(cancel).not.toHaveBeenCalled();
    expect(result.cancelled).toEqual([expect.objectContaining({ providerState: "no_subscription" })]);
    expect(updateSchedule).toHaveBeenCalledTimes(1);
  });
});

describe("already cancelled / duplicate requests", () => {
  it("treats a subscription the provider reports as already cancelled as success", async () => {
    cancel.mockRejectedValueOnce(stripeError("invalid_request_error"));
    retrieve.mockResolvedValueOnce({ status: "canceled" });
    findManySchedules.mockResolvedValueOnce([schedule()]);

    const result = await cancelRecurringGiftsForAccountDeletion("user-1");

    expect(result.failed).toEqual([]);
    expect(result.cancelled[0].providerState).toBe("already_cancelled");
    expect(updateSchedule).toHaveBeenCalledTimes(1);
  });

  it("treats a lost response after a successful cancel (network error, then provider shows cancelled) as success", async () => {
    cancel.mockRejectedValueOnce(stripeError("api_connection_error", 0));
    retrieve.mockResolvedValueOnce({ status: "canceled" });
    expect(await cancelSubscriptionAtProvider(schedule())).toEqual({ ok: true, providerState: "already_cancelled" });
  });

  it("treats a subscription that does not exist in its account as nothing left to charge, and records that in the audit trail", async () => {
    cancel.mockRejectedValueOnce(stripeError("resource_missing", 404));
    retrieve.mockRejectedValueOnce(stripeError("resource_missing", 404));
    findManySchedules.mockResolvedValueOnce([schedule()]);

    const result = await cancelRecurringGiftsForAccountDeletion("user-1");

    expect(result.cancelled[0].providerState).toBe("not_found");
    expect(createAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ providerState: "not_found" }) })
    );
  });

  it("a gift whose stored Stripe account isn't its organization's own is never called cancelled, and Stripe isn't asked", async () => {
    // Read on the wrong account, Stripe would say "no such subscription" for a
    // gift that is still charging on its real account.
    findManySchedules.mockResolvedValueOnce([schedule({ organizationId: "org-a", stripeConnectedAccountId: "acct_orgB" })]);

    const result = await cancelRecurringGiftsForAccountDeletion("user-1");

    expect(result.cancelled).toEqual([]);
    expect(result.failed).toEqual([expect.objectContaining({ reason: "account_not_this_organizations" })]);
    expect(cancel).not.toHaveBeenCalled();
    expect(retrieve).not.toHaveBeenCalled();
    expect(updateSchedule).not.toHaveBeenCalled();
  });

  it("records the request first, as a donor's request, so a gift Stripe can't confirm yet stays waiting", async () => {
    findManySchedules.mockResolvedValueOnce([schedule()]);
    cancel.mockRejectedValueOnce(stripeError("api_error", 500));
    retrieve.mockRejectedValueOnce(stripeError("api_error", 500));
    await cancelRecurringGiftsForAccountDeletion("user-1");
    expect(createAuditEvent.mock.calls[0][0]).toMatchObject({ action: "giving.recurring_cancel_requested", metadata: expect.objectContaining({ by: "donor" }) });
  });

  it("a gift still being set up is looked for at Stripe first; one found running there is cancelled, not just closed", async () => {
    findManySchedules.mockResolvedValueOnce([schedule({ status: "PENDING_SETUP", providerSubscriptionId: null })]);
    findUnlinkedSubscription.mockResolvedValueOnce({ link: { providerSubscriptionId: "sub_found", stripeConnectedAccountId: "acct_orgA" } });
    const result = await cancelRecurringGiftsForAccountDeletion("user-1");
    expect(cancel).toHaveBeenCalledWith("sub_found", expect.anything());
    expect(result.cancelled).toEqual([expect.objectContaining({ providerState: "cancelled" })]);
  });

  it("a gift still being set up that can't be checked at Stripe is not closed", async () => {
    findManySchedules.mockResolvedValueOnce([schedule({ status: "PENDING_SETUP", providerSubscriptionId: null })]);
    findUnlinkedSubscription.mockResolvedValueOnce({ failure: "account_disconnected" });
    const result = await cancelRecurringGiftsForAccountDeletion("user-1");
    expect(result.cancelled).toEqual([]);
    expect(result.failed).toEqual([expect.objectContaining({ reason: "setup_not_checked:account_disconnected" })]);
    expect(updateSchedule).not.toHaveBeenCalled();
  });

  it("renewal invoices still being retried are stopped; if that fails the gift is not called cancelled", async () => {
    findManySchedules.mockResolvedValueOnce([schedule()]);
    stopUnpaidRenewalsOf.mockRejectedValueOnce(new Error("invoice could not be voided"));
    const result = await cancelRecurringGiftsForAccountDeletion("user-1");
    expect(stopUnpaidRenewalsOf).toHaveBeenCalledWith(expect.objectContaining({ providerSubscriptionId: expect.any(String) }));
    expect(result.failed).toEqual([expect.objectContaining({ reason: "renewal_invoices_not_stopped" })]);
    expect(updateSchedule).not.toHaveBeenCalled();
  });

  it("a second run finds nothing open and does nothing (schedules already cancelled are not selected)", async () => {
    findManySchedules.mockResolvedValueOnce([]);
    const result = await cancelRecurringGiftsForAccountDeletion("user-1");
    expect(result).toEqual({ cancelled: [], failed: [] });
    expect(cancel).not.toHaveBeenCalled();
    expect(updateSchedule).not.toHaveBeenCalled();
  });
});

describe("failures are reported, never hidden", () => {
  it("Stripe API failure: the gift is reported as failed and its local row is left untouched (still open)", async () => {
    cancel.mockRejectedValueOnce(stripeError("api_error", 500));
    retrieve.mockResolvedValueOnce({ status: "active" });
    findManySchedules.mockResolvedValueOnce([schedule()]);

    const result = await cancelRecurringGiftsForAccountDeletion("user-1");

    expect(result.cancelled).toEqual([]);
    expect(result.failed).toEqual([expect.objectContaining({ scheduleId: "sch-1", reason: "cancel_failed:api_error" })]);
    expect(updateSchedule).not.toHaveBeenCalled();
    expect(createAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "giving.recurring_cancel_failed",
        metadata: expect.objectContaining({ via: "account_deletion", reason: "cancel_failed:api_error" }),
      })
    );
  });

  it("network failure on both the cancel and the verification read is a failure, not an assumed success", async () => {
    cancel.mockRejectedValueOnce(stripeError("api_connection_error", 0));
    retrieve.mockRejectedValueOnce(stripeError("api_connection_error", 0));
    expect(await cancelSubscriptionAtProvider(schedule())).toEqual({ ok: false, reason: "cancel_failed:api_connection_error" });
  });

  it("a cancel call that returns a subscription that is not cancelled is a failure", async () => {
    cancel.mockResolvedValueOnce({ status: "active" });
    expect(await cancelSubscriptionAtProvider(schedule())).toEqual({ ok: false, reason: "unexpected_status:active" });
  });

  it("a missing provider configuration (e.g. no test-mode key) is a failure", async () => {
    getStripeForSchedule.mockRejectedValueOnce(Object.assign(new Error("not configured"), { status: 501 }));
    const result = await cancelSubscriptionAtProvider(schedule());
    expect(result.ok).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("partial completion: every gift is attempted; the ones that succeed stay cancelled, the failure is reported", async () => {
    findManySchedules.mockResolvedValueOnce([
      schedule({ id: "sch-1", providerSubscriptionId: "sub_1" }),
      schedule({ id: "sch-2", providerSubscriptionId: "sub_2" }),
      schedule({ id: "sch-3", providerSubscriptionId: "sub_3" }),
    ]);
    cancel
      .mockResolvedValueOnce({ status: "canceled" })
      .mockRejectedValueOnce(stripeError("rate_limit", 429))
      .mockResolvedValueOnce({ status: "canceled" });
    retrieve.mockResolvedValueOnce({ status: "active" });

    const result = await cancelRecurringGiftsForAccountDeletion("user-1");

    expect(result.cancelled.map((g) => g.scheduleId)).toEqual(["sch-1", "sch-3"]);
    expect(result.failed.map((g) => g.scheduleId)).toEqual(["sch-2"]);
    expect(updateSchedule).toHaveBeenCalledTimes(2);
  });

  it("an audit-log write failure does not turn a completed cancellation into a reported failure", async () => {
    createAuditEvent.mockRejectedValueOnce(new Error("audit db down"));
    findManySchedules.mockResolvedValueOnce([schedule()]);
    const result = await cancelRecurringGiftsForAccountDeletion("user-1");
    expect(result.failed).toEqual([]);
    expect(result.cancelled).toHaveLength(1);
  });
});

describe("disclosure before confirmation", () => {
  it("lists the gifts that will be cancelled, without incomplete checkouts", async () => {
    findManySchedules.mockResolvedValueOnce([
      schedule(),
      schedule({ id: "sch-pending", status: "PENDING_SETUP", providerSubscriptionId: null }),
    ]);
    const gifts = await listRecurringGiftsAffectedByDeletion("user-1");
    expect(gifts).toEqual([
      expect.objectContaining({ scheduleId: "sch-1", organizationName: "Org A", fundName: "General Fund", amount: 25, frequency: "MONTHLY" }),
    ]);
    expect(cancel).not.toHaveBeenCalled();
    expect(updateSchedule).not.toHaveBeenCalled();
  });
});

describe("checkout completed after the schedule was cancelled", () => {
  it("cancels the newly created subscription and audits it", async () => {
    const result = await cancelSubscriptionLinkedToCancelledSchedule({
      id: "sch-1",
      organizationId: "org-a",
      contributorUserId: "user-1",
      stripeConnectedAccountId: "acct_orgA",
      providerSubscriptionId: "sub_late",
    });
    expect(result).toEqual({ ok: true, providerState: "cancelled" });
    expect(cancel).toHaveBeenCalledWith("sub_late", { stripeAccount: "acct_orgA" });
    expect(createAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "giving.recurring_cancelled",
        metadata: expect.objectContaining({ via: "late_checkout_on_cancelled_schedule" }),
      })
    );
  });
});
