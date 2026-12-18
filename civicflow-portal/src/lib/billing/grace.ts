import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * Seven days of grace after a failed renewal (decided by APH Technologies on
 * 2026-12-16). Stripe usually tries a failed renewal again over several days;
 * until now the organization dropped to the free plan at the first failure.
 *
 *  - The first failure starts the grace period: the organization keeps its
 *    plan and access for seven days from when we learned of it.
 *  - Further failures, and repeated or late copies of the same notice, never
 *    start or extend it: it is set only when none is running.
 *  - A successful payment ends it and nothing is lost.
 *  - When it runs out, access ends at that moment (checked against the clock
 *    on every request, like a trial), without waiting for any job.
 *  - A cancelled subscription has no grace.
 *  - The organization's owners and administrators are told once, when it
 *    starts.
 */
export const GRACE_PERIOD_DAYS = 7;
const GRACE_MS = GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000;

export type GraceChange = { graceEndsAt: Date; paymentFailedAt: Date } | null;

/** The grace period running for a subscription, if any; used to send the
 *  owners' notice once per grace period, also when the first try failed. */
export function runningGrace(status: string, data: { graceEndsAt: Date | null; paymentFailedAt: Date | null }, now: Date): GraceChange {
  if (!inGrace({ status, graceEndsAt: data.graceEndsAt }, now) || !data.paymentFailedAt) return null;
  return { graceEndsAt: data.graceEndsAt as Date, paymentFailedAt: data.paymentFailedAt };
}

/**
 * The grace fields for a subscription after Stripe reports `status`.
 * `previous` is what is stored now. Returns the fields to write and whether a
 * grace period has just started.
 */
export function nextGrace(
  status: string,
  previous: { status?: string | null; graceEndsAt: Date | null; paymentFailedAt: Date | null } | null,
  learnedAt: Date
): { data: { graceEndsAt: Date | null; paymentFailedAt: Date | null }; started: GraceChange } {
  if (status === "past_due") {
    if (previous?.graceEndsAt) return { data: { graceEndsAt: previous.graceEndsAt, paymentFailedAt: previous.paymentFailedAt }, started: null };
    // Already past due before grace existed (or with its grace cleared by Stripe
    // giving up): no grace now. Only a failure after a paid period starts one.
    if (previous?.status === "past_due" || previous?.status === "unpaid") return { data: { graceEndsAt: null, paymentFailedAt: previous.paymentFailedAt }, started: null };
    const graceEndsAt = new Date(learnedAt.getTime() + GRACE_MS);
    return { data: { graceEndsAt, paymentFailedAt: learnedAt }, started: { graceEndsAt, paymentFailedAt: learnedAt } };
  }
  if (status === "unpaid") {
    // Stripe gave up retrying: keep the dates for the record; the status alone denies access.
    return { data: { graceEndsAt: previous?.graceEndsAt ?? null, paymentFailedAt: previous?.paymentFailedAt ?? null }, started: null };
  }
  // Paid again, trialing or cancelled: no grace.
  return { data: { graceEndsAt: null, paymentFailedAt: null }, started: null };
}

export function inGrace(subscription: { status: string; graceEndsAt: Date | null }, now: Date): boolean {
  return subscription.status === "past_due" && Boolean(subscription.graceEndsAt) && (subscription.graceEndsAt as Date).getTime() > now.getTime();
}

/**
 * Tells the organization's owners and administrators that a renewal failed
 * and until when their plan continues. No amount and no card details: the
 * billing page shows those to people allowed to see them.
 */
export async function notifyGraceStarted(tx: Prisma.TransactionClient, organizationId: string, graceEndsAt: Date) {
  const [organization, admins] = await Promise.all([
    tx.organization.findUnique({ where: { id: organizationId }, select: { name: true } }),
    tx.organizationMembership.findMany({
      where: { organizationId, status: "active", role: { in: ["ORG_OWNER", "ORG_ADMIN"] } },
      select: { user: { select: { email: true } } },
    }),
  ]);
  const recipients = [...new Set(admins.map((row) => row.user?.email).filter((email): email is string => Boolean(email)))];
  if (recipients.length === 0) return 0;
  const { sendEmail } = await import("@/lib/mail");
  const { getServerEnv } = await import("@/lib/env");
  const base = getServerEnv().NEXTAUTH_URL.replace(/\/+$/, "");
  const until = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(graceEndsAt);
  const name = organization?.name ?? "your organization";
  const text = [
    `The latest payment for ${name}'s Unestra plan did not go through.`,
    "",
    `Your plan and everything in it continue until ${until}. Stripe will try the payment again during that time.`,
    `To keep access after ${until}, please check the payment method: ${base}/settings/billing`,
    "",
    "If the payment goes through, nothing changes and no data is lost.",
  ].join("\n");
  for (const to of recipients) {
    await sendEmail({ to, subject: "Action needed: update your Unestra payment method", text });
  }
  return recipients.length;
}

export async function graceForOrganization(organizationId: string, now: Date = new Date()) {
  const rows = await prisma.subscription.findMany({ where: { organizationId, status: "past_due", graceEndsAt: { gt: now } }, select: { graceEndsAt: true }, orderBy: { graceEndsAt: "asc" }, take: 1 });
  return rows[0]?.graceEndsAt ?? null;
}
