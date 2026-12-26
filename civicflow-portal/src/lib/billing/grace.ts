/**
 * Seven days of grace after a failed renewal (decided by APH Technologies on
 * 2026-12-16; corrected 2026-12-18: Unestra has no free plan, so the end of
 * grace suspends the subscription instead of moving the organization to one).
 *
 *  - The first failure starts the grace period: the organization keeps its
 *    plan and access for seven days from when we learned of it.
 *  - Further failures, Stripe giving up ("unpaid"), and repeated or late
 *    copies of the same notice never start or extend it.
 *  - A successful payment ends it and nothing is lost.
 *  - When it runs out, the subscription is suspended at that moment (checked
 *    against the clock on every request, like a trial), without waiting for
 *    any job. The organization keeps its plan on record and all of its data;
 *    paying restores access.
 *  - A cancelled subscription has no grace.
 *  - The e-mails this leads to are planned in src/lib/billing/notices.ts.
 */
export const GRACE_PERIOD_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const GRACE_MS = GRACE_PERIOD_DAYS * DAY_MS;

/** A subscription whose renewal failed: Stripe is retrying, or has stopped. */
export function isPaymentOutstanding(status: string | null | undefined): boolean {
  return status === "past_due" || status === "unpaid";
}

export type GraceChange = { graceEndsAt: Date; paymentFailedAt: Date } | null;

/**
 * The grace fields for a subscription after Stripe reports `status`.
 * `previous` is what is stored now. Returns the fields to write, whether a
 * grace period has just started, and whether a grace period has just ended
 * with a successful payment.
 */
export function nextGrace(
  status: string,
  previous: { status?: string | null; graceEndsAt: Date | null; paymentFailedAt: Date | null } | null,
  learnedAt: Date
): {
  data: { graceEndsAt: Date | null; paymentFailedAt: Date | null };
  started: GraceChange;
  recovered: { paymentFailedAt: Date } | null;
  ended: { paymentFailedAt: Date } | null;
} {
  if (isPaymentOutstanding(status)) {
    if (previous?.graceEndsAt) {
      return { data: { graceEndsAt: previous.graceEndsAt, paymentFailedAt: previous.paymentFailedAt }, started: null, recovered: null, ended: null };
    }
    // Already outstanding before grace existed: no grace now. Only a failure
    // after a paid period starts one.
    if (isPaymentOutstanding(previous?.status)) {
      return { data: { graceEndsAt: null, paymentFailedAt: previous?.paymentFailedAt ?? null }, started: null, recovered: null, ended: null };
    }
    const graceEndsAt = new Date(learnedAt.getTime() + GRACE_MS);
    return { data: { graceEndsAt, paymentFailedAt: learnedAt }, started: { graceEndsAt, paymentFailedAt: learnedAt }, recovered: null, ended: null };
  }
  const failedAt = previous?.paymentFailedAt ?? null;
  const paid = status === "active";
  return {
    data: { graceEndsAt: null, paymentFailedAt: null },
    started: null,
    recovered: paid && failedAt ? { paymentFailedAt: failedAt } : null,
    ended: !paid && failedAt ? { paymentFailedAt: failedAt } : null,
  };
}

export function inGrace(subscription: { status: string; graceEndsAt: Date | null }, now: Date): boolean {
  return isPaymentOutstanding(subscription.status) && Boolean(subscription.graceEndsAt) && (subscription.graceEndsAt as Date).getTime() > now.getTime();
}

export const graceDay = (paymentFailedAt: Date, day: number) => new Date(paymentFailedAt.getTime() + day * DAY_MS);
