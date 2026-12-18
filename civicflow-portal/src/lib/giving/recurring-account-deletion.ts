import type { RecurringFrequency, RecurringScheduleStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { logGivingEvent } from "./telemetry";
import { getStripeForSchedule } from "./recurring-self-service";

/**
 * Account deletion × recurring gifts.
 *
 * A recurring gift is the ONLY recurring payment authorization that belongs
 * to a person rather than to an organization: a Stripe subscription, usually
 * on the organization's connected account, created from that person's own
 * checkout (RecurringContributionSchedule.contributorUserId). Deleting the
 * account removes the only login that can manage it, so it must be cancelled
 * at the provider as part of deletion — otherwise it keeps charging a card
 * whose owner can no longer sign in to stop it.
 *
 * Deliberately NOT touched here, because none of them belongs to the person:
 *  - Subscription (the ORGANIZATION's Unestra plan — a different table and a
 *    different Stripe customer; nothing in this file can reach it);
 *  - dues, payment links, pledges and one-time gifts (no stored authorization
 *    to charge again);
 *  - any other member's schedules (every query below is keyed by
 *    contributorUserId).
 *
 * Rules:
 *  - provider first: the local row becomes CANCELLED only after the provider
 *    confirms the subscription is cancelled;
 *  - every schedule is attempted even if an earlier one fails, and a failure
 *    is reported — never swallowed — so the caller can refuse to complete
 *    the deletion;
 *  - safe to repeat: a schedule that is already cancelled locally or at the
 *    provider is success, so a retry after a partial failure only does the
 *    remaining work.
 */

/** Statuses that can still produce a charge (or become chargeable). */
export const OPEN_RECURRING_STATUSES: RecurringScheduleStatus[] = [
  "PENDING_SETUP",
  "ACTIVE",
  "PAUSED",
  "PAYMENT_ACTION_REQUIRED",
  "PAYMENT_FAILED",
];

export const ACCOUNT_DELETION_CANCEL_REASON = "account_deleted";

export interface RecurringGiftSummary {
  scheduleId: string;
  organizationId: string;
  organizationName: string;
  fundName: string;
  amount: number;
  currency: string;
  frequency: RecurringFrequency;
  status: RecurringScheduleStatus;
}

export type ProviderCancellation =
  | { ok: true; providerState: "cancelled" | "already_cancelled" | "not_found" | "no_subscription" }
  | { ok: false; reason: string };

export interface RecurringGiftCancellationResult {
  cancelled: (RecurringGiftSummary & { providerState: string })[];
  failed: (RecurringGiftSummary & { reason: string })[];
}

type ScheduleRow = Awaited<ReturnType<typeof loadOpenSchedules>>[number];

async function loadOpenSchedules(userId: string) {
  return prisma.recurringContributionSchedule.findMany({
    where: { contributorUserId: userId, status: { in: OPEN_RECURRING_STATUSES } },
    orderBy: { createdAt: "asc" },
    include: { fund: { select: { name: true } }, organization: { select: { name: true } } },
  });
}

function summarize(schedule: ScheduleRow): RecurringGiftSummary {
  return {
    scheduleId: schedule.id,
    organizationId: schedule.organizationId,
    organizationName: schedule.organization.name,
    fundName: schedule.fund.name,
    amount: Number(schedule.amount),
    currency: schedule.currency,
    frequency: schedule.frequency,
    status: schedule.status,
  };
}

/** What the person is told BEFORE confirming: the gifts deletion will cancel.
 * PENDING_SETUP rows (a checkout that was never completed) carry no
 * authorization and are not shown, though deletion closes them too. */
export async function listRecurringGiftsAffectedByDeletion(userId: string): Promise<RecurringGiftSummary[]> {
  const schedules = await loadOpenSchedules(userId);
  return schedules.filter((s) => s.status !== "PENDING_SETUP").map(summarize);
}

function errorCode(error: unknown): string {
  const e = error as { code?: unknown; type?: unknown; statusCode?: unknown } | null;
  if (e && typeof e.code === "string") return e.code;
  if (e && typeof e.type === "string") return e.type;
  if (e && typeof e.statusCode === "number") return `http_${e.statusCode}`;
  return "unknown_error";
}

/**
 * Cancels one subscription at the provider, in the schedule's OWN account
 * context, and returns success only when the provider's state is known to be
 * "cancelled" (or the subscription does not exist there). An error from the
 * cancel call is never taken at face value: the subscription is re-read, so
 * "already cancelled" and a lost response after a successful cancel both
 * resolve to success, and anything else resolves to failure.
 */
export async function cancelSubscriptionAtProvider(schedule: {
  organizationId: string;
  stripeConnectedAccountId: string | null;
  providerSubscriptionId: string | null;
}): Promise<ProviderCancellation> {
  if (!schedule.providerSubscriptionId) return { ok: true, providerState: "no_subscription" };
  const subscriptionId = schedule.providerSubscriptionId;

  // Stripe answers "no such subscription" for any subscription read on the
  // wrong account, which would be taken as "already gone" below while the
  // gift still charges on its real account. So the account must be this
  // organization's own before anything is asked; otherwise nothing is
  // cancelled and the caller refuses to finish (integration review).
  if (schedule.stripeConnectedAccountId) {
    const own = await prisma.organizationStripeAccount.findFirst({
      where: { organizationId: schedule.organizationId, stripeAccountId: schedule.stripeConnectedAccountId },
      select: { id: true },
    });
    if (!own) return { ok: false, reason: "account_not_this_organizations" };
  }

  let client: Awaited<ReturnType<typeof getStripeForSchedule>>;
  try {
    client = await getStripeForSchedule(schedule);
  } catch (error) {
    return { ok: false, reason: `provider_unavailable:${errorCode(error)}` };
  }
  const { stripe, stripeAccountOptions } = client;

  try {
    const cancelled = await stripe.subscriptions.cancel(subscriptionId, stripeAccountOptions);
    if (cancelled.status === "canceled") return { ok: true, providerState: "cancelled" };
    return { ok: false, reason: `unexpected_status:${cancelled.status}` };
  } catch (cancelError) {
    try {
      const current = await stripe.subscriptions.retrieve(subscriptionId, stripeAccountOptions);
      if (current.status === "canceled") return { ok: true, providerState: "already_cancelled" };
      return { ok: false, reason: `cancel_failed:${errorCode(cancelError)}` };
    } catch (retrieveError) {
      if (errorCode(retrieveError) === "resource_missing") return { ok: true, providerState: "not_found" };
      return { ok: false, reason: `cancel_failed:${errorCode(cancelError)}` };
    }
  }
}

async function audit(schedule: ScheduleRow, action: string, metadata: Record<string, string | number | boolean | null>) {
  try {
    const { createAuditEvent } = await import("@/lib/audit");
    await createAuditEvent({
      organizationId: schedule.organizationId,
      actorUserId: schedule.contributorUserId,
      action,
      entityType: "recurring_contribution_schedule",
      entityId: schedule.id,
      metadata: { via: "account_deletion", ...metadata },
    });
  } catch (error) {
    // An audit write must never turn a completed cancellation into a
    // reported failure (the money side is already correct); it is logged so
    // the gap is visible.
    console.error(JSON.stringify({ event: "ACCOUNT_DELETION_RECURRING_AUDIT_FAILED", scheduleId: schedule.id, action, error: errorCode(error) }));
  }
}

/**
 * Cancels every open recurring gift of one person. Called by account
 * deletion BEFORE the account is anonymized; the caller must not complete
 * the deletion when `failed` is non-empty.
 */
export async function cancelRecurringGiftsForAccountDeletion(userId: string): Promise<RecurringGiftCancellationResult> {
  const schedules = await loadOpenSchedules(userId);
  const result: RecurringGiftCancellationResult = { cancelled: [], failed: [] };

  const { findUnlinkedSubscription, stopUnpaidRenewalsOf } = await import("./recurring-cancellation");
  for (const row of schedules) {
    let schedule = row;
    // Recorded first, as fault 4 records a donor's request: if Stripe can't
    // confirm now, the gift is listed as waiting and Stripe's later notice
    // finishes the request.
    await audit(schedule, "giving.recurring_cancel_requested", { by: "donor", reason: ACCOUNT_DELETION_CANCEL_REASON });

    // Still "being set up": the notice about it may have been lost while it
    // already charges at Stripe. Look there before closing it.
    let provider: ProviderCancellation;
    if (!schedule.providerSubscriptionId) {
      const setup = await findUnlinkedSubscription(schedule).catch(() => ({ failure: "stripe_unavailable" as const }));
      if ("link" in setup && setup.link) {
        schedule = { ...schedule, ...setup.link } as ScheduleRow;
        provider = await cancelSubscriptionAtProvider(schedule);
      } else if (setup.failure) {
        provider = { ok: false, reason: `setup_not_checked:${setup.failure}` };
      } else {
        provider = { ok: true, providerState: "no_subscription" };
      }
    } else {
      provider = await cancelSubscriptionAtProvider(schedule);
    }
    // A renewal that failed and is being retried would still be charged.
    if (provider.ok && schedule.providerSubscriptionId && provider.providerState !== "not_found") {
      const subscription = schedule.providerSubscriptionId;
      try {
        await stopUnpaidRenewalsOf({ stripeConnectedAccountId: schedule.stripeConnectedAccountId, providerSubscriptionId: subscription });
      } catch {
        provider = { ok: false, reason: "renewal_invoices_not_stopped" };
      }
    }
    if (!provider.ok) {
      result.failed.push({ ...summarize(schedule), reason: provider.reason });
      logGivingEvent("GIVING_RECURRING_CANCEL_FAILED", { organizationId: schedule.organizationId, scheduleId: schedule.id });
      await audit(schedule, "giving.recurring_cancel_failed", { reason: provider.reason });
      continue;
    }

    await prisma.recurringContributionSchedule.update({
      where: { id: schedule.id },
      data: {
        status: "CANCELLED",
        cancelledAt: new Date(),
        cancelReason: ACCOUNT_DELETION_CANCEL_REASON,
        nextContributionDate: null,
      },
    });
    result.cancelled.push({ ...summarize(schedule), providerState: provider.providerState });
    logGivingEvent("GIVING_RECURRING_CANCELLED", { organizationId: schedule.organizationId, scheduleId: schedule.id });
    await audit(schedule, "giving.recurring_cancelled", { providerState: provider.providerState, previousStatus: schedule.status });
  }

  return result;
}

/**
 * Safety net for one race: a checkout that was still open when the account
 * was deleted (schedule closed locally, no subscription yet) and is completed
 * afterwards. The provider then creates a live subscription for a schedule
 * that is already cancelled. Called when such a subscription is linked; it is
 * cancelled immediately. The first payment taken at that checkout is NOT
 * refunded here — refunds are a decision for the organization.
 */
export async function cancelSubscriptionLinkedToCancelledSchedule(schedule: {
  id: string;
  organizationId: string;
  contributorUserId: string;
  stripeConnectedAccountId: string | null;
  providerSubscriptionId: string | null;
}): Promise<ProviderCancellation> {
  const provider = await cancelSubscriptionAtProvider(schedule);
  try {
    const { createAuditEvent } = await import("@/lib/audit");
    await createAuditEvent({
      organizationId: schedule.organizationId,
      actorUserId: schedule.contributorUserId,
      action: provider.ok ? "giving.recurring_cancelled" : "giving.recurring_cancel_failed",
      entityType: "recurring_contribution_schedule",
      entityId: schedule.id,
      metadata: {
        via: "late_checkout_on_cancelled_schedule",
        ...(provider.ok ? { providerState: provider.providerState } : { reason: provider.reason }),
      },
    });
  } catch {
    // see audit() above
  }
  if (!provider.ok) {
    console.error(JSON.stringify({ event: "GIVING_RECURRING_LATE_LINK_CANCEL_FAILED", scheduleId: schedule.id, reason: provider.reason }));
  }
  return provider;
}
