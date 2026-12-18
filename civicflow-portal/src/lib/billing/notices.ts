import type Stripe from "stripe";
import type { BillingNotice, BillingNoticeKind, Prisma } from "@prisma/client";
import type { Role } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { graceDay, isPaymentOutstanding } from "@/lib/billing/grace";

/**
 * The e-mails a failed subscription renewal leads to:
 *
 *   day 0  PAYMENT_FAILED        the renewal failed; seven days of grace
 *   day 3  REMINDER_DAY_3        still outstanding
 *   day 6  FINAL_REMINDER_DAY_6  last reminder before suspension
 *   day 7  GRACE_EXPIRED         access is suspended
 *   any    PAYMENT_RECOVERED     paid again; access continues or is restored
 *
 * How it stays correct:
 *  - Planning, not sending, happens inside the payment transaction
 *    (sync-subscription.ts). A mail server that is down can never fail or
 *    delay recording a payment.
 *  - One row per (subscription, failed renewal, kind), enforced by a unique
 *    key: repeated, late or out-of-order Stripe events cannot plan an e-mail
 *    twice, and the grace end date stored on the row never moves.
 *  - A successful payment, Stripe ending the subscription, or a new failure
 *    episode closes every e-mail still waiting.
 *  - Before sending, the job asks Stripe for the subscription's status now and
 *    checks our row still describes the same failed renewal; otherwise the
 *    e-mail is skipped, with the reason kept.
 *  - Recipients: the organization's owners and members whose role holds the
 *    billing:manage permission, re-read at sending time. Never other
 *    administrators.
 *  - Each recipient is recorded as soon as their e-mail is accepted, so a
 *    retry after a partial failure does not repeat it.
 *  - Nothing is sent unless BILLING_NOTICES_ENABLED is "true" and the
 *    billing-notices job is switched on. Both are off by default.
 *  - Rows are never deleted; with the audit events they are the history.
 */

export const BILLING_NOTICE_KINDS: readonly BillingNoticeKind[] = [
  "PAYMENT_FAILED",
  "REMINDER_DAY_3",
  "FINAL_REMINDER_DAY_6",
  "GRACE_EXPIRED",
  "PAYMENT_RECOVERED",
];

/** An e-mail is not sent more than this long after it was due. */
export const MAX_LATENESS_MS = 24 * 60 * 60 * 1000;
export const MAX_ATTEMPTS = 5;
const LOCK_MS = 5 * 60 * 1000;

type Tx = Prisma.TransactionClient;

export function billingNoticesEnabled(): boolean {
  return process.env.BILLING_NOTICES_ENABLED === "true";
}

/** Plans the four grace e-mails for a renewal that has just failed. */
export async function planGraceNotices(
  tx: Tx,
  input: { organizationId: string; subscriptionId: string; paymentFailedAt: Date; graceEndsAt: Date }
) {
  const due: [BillingNoticeKind, Date][] = [
    ["PAYMENT_FAILED", input.paymentFailedAt],
    ["REMINDER_DAY_3", graceDay(input.paymentFailedAt, 3)],
    ["FINAL_REMINDER_DAY_6", graceDay(input.paymentFailedAt, 6)],
    ["GRACE_EXPIRED", input.graceEndsAt],
  ];
  await tx.billingNotice.createMany({
    data: due.map(([kind, dueAt]) => ({
      organizationId: input.organizationId,
      subscriptionId: input.subscriptionId,
      paymentFailedAt: input.paymentFailedAt,
      graceEndsAt: input.graceEndsAt,
      kind,
      dueAt,
    })),
    skipDuplicates: true,
  });
}

/** Closes every e-mail of a failed renewal that has not been sent yet. */
export async function closePendingNotices(tx: Tx, subscriptionId: string, reason: string) {
  const { count } = await tx.billingNotice.updateMany({
    where: { subscriptionId, status: "PENDING", kind: { not: "PAYMENT_RECOVERED" } },
    data: { status: "CANCELLED", closedReason: reason, lockedUntil: null },
  });
  return count;
}

/** Plans the confirmation that a failed renewal has been paid. */
export async function planRecoveryNotice(
  tx: Tx,
  input: { organizationId: string; subscriptionId: string; paymentFailedAt: Date; now: Date }
) {
  await tx.billingNotice.createMany({
    data: [{ organizationId: input.organizationId, subscriptionId: input.subscriptionId, paymentFailedAt: input.paymentFailedAt, kind: "PAYMENT_RECOVERED", dueAt: input.now }],
    skipDuplicates: true,
  });
}

/**
 * The people who receive billing e-mails: active owners, and active members
 * whose role in this organization holds billing:manage (by default no other
 * role does; an owner can grant it). Platform staff are never included.
 */
export async function billingRecipients(organizationId: string, client: Tx | typeof prisma = prisma) {
  const memberships = await client.organizationMembership.findMany({
    where: { organizationId, status: "active", role: { notIn: ["MEMBER", "SUPER_ADMIN"] } },
    select: { role: true, user: { select: { id: true, email: true } } },
  });
  const { getEffectivePermissions } = await import("@/lib/role-permissions");
  const allowed = new Map<Role, boolean>();
  const recipients = new Map<string, string>();
  for (const { role, user } of memberships) {
    if (!user?.email) continue;
    if (!allowed.has(role)) {
      allowed.set(role, role === "ORG_OWNER" || (await getEffectivePermissions(organizationId, role)).includes("billing:manage"));
    }
    if (allowed.get(role)) recipients.set(user.id, user.email);
  }
  return [...recipients].map(([userId, email]) => ({ userId, email }));
}

function formatGraceEnd(graceEndsAt: Date, timeZone: string) {
  const format = (zone: string) =>
    new Intl.DateTimeFormat("en-US", {
      year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: zone, timeZoneName: "short",
    }).format(graceEndsAt);
  try {
    return format(timeZone);
  } catch {
    return format("UTC");
  }
}

/**
 * The text of each e-mail. No amounts, card details or invoice numbers, in
 * the subject or anywhere else: the billing page shows those to people
 * allowed to see them. The first e-mail follows the wording APH Technologies
 * approved on 2026-12-18.
 */
export function renderBillingNotice(
  kind: BillingNoticeKind,
  input: { organizationName: string; graceEndsAt: Date | null; timeZone: string; billingUrl: string; supportEmail: string }
): { subject: string; text: string } {
  const ends = input.graceEndsAt ? formatGraceEnd(input.graceEndsAt, input.timeZone) : "";
  const greeting = `Hello ${input.organizationName} Administrator,`;
  const signature = ["Thank you for choosing Unestra.", "", "The Unestra Team", "APH Technologies LLC", "getunestra.com"];
  const help = `If you need assistance, please contact Unestra Support at ${input.supportEmail}.`;
  const onExpiry =
    "If payment remains outstanding when the grace period expires, your organization's subscription access will be temporarily suspended. Your existing organizational records will remain preserved, and applicable subscription access will be restored upon successful payment.";

  switch (kind) {
    case "PAYMENT_FAILED":
      return {
        subject: `Action needed: Unestra subscription payment for ${input.organizationName}`,
        text: [
          greeting,
          "",
          "We were unable to process your recent Unestra subscription renewal.",
          "",
          "To avoid interrupting your organization's activities, we have automatically applied a seven-day grace period. Your existing subscription features will remain available during this period.",
          "",
          `Grace period ends: ${ends}`,
          "",
          "Please review your billing information and resolve the payment issue before the grace period expires.",
          "",
          `Manage your subscription: ${input.billingUrl}`,
          "",
          onExpiry,
          "",
          // The approved wording, word for word: no address on this line.
          "If you need assistance, please contact Unestra Support.",
          "",
          ...signature,
        ].join("\n"),
      };
    case "REMINDER_DAY_3":
    case "FINAL_REMINDER_DAY_6": {
      const final = kind === "FINAL_REMINDER_DAY_6";
      return {
        subject: final
          ? `Final reminder: Unestra subscription payment for ${input.organizationName}`
          : `Reminder: Unestra subscription payment for ${input.organizationName}`,
        text: [
          greeting,
          "",
          final
            ? "This is a final reminder that your organization's Unestra subscription payment is still outstanding."
            : "This is a reminder that your organization's Unestra subscription payment is still outstanding.",
          "",
          "Your existing subscription features remain available until the grace period ends.",
          "",
          `Grace period ends: ${ends}`,
          "",
          "Please review your billing information and resolve the payment issue before then.",
          "",
          `Manage your subscription: ${input.billingUrl}`,
          "",
          onExpiry,
          "",
          help,
          "",
          ...signature,
        ].join("\n"),
      };
    }
    case "GRACE_EXPIRED":
      return {
        subject: `Unestra subscription access suspended for ${input.organizationName}`,
        text: [
          greeting,
          "",
          "The seven-day grace period for your organization's Unestra subscription has ended and the payment is still outstanding, so your organization's subscription access has been temporarily suspended.",
          "",
          "Your organization's records, financial history, settings and membership information remain preserved. Nothing has been deleted.",
          "",
          "Organization owners and billing administrators can still sign in to update the payment method. Access will be restored once the payment succeeds.",
          "",
          `Manage your subscription: ${input.billingUrl}`,
          "",
          help,
          "",
          ...signature,
        ].join("\n"),
      };
    case "PAYMENT_RECOVERED":
      return {
        subject: `Unestra subscription payment received for ${input.organizationName}`,
        text: [
          greeting,
          "",
          "Your organization's Unestra subscription payment has been received. Your subscription is active and access to your existing subscription features continues.",
          "",
          "No further action is needed.",
          "",
          `Manage your subscription: ${input.billingUrl}`,
          "",
          help,
          "",
          ...signature,
        ].join("\n"),
      };
  }
}

export type NoticeDecision = { send: true } | { send: false; reason: string; retry?: boolean };

/**
 * Whether a due e-mail may still be sent, from the subscription as Stripe
 * reports it now and as we store it. Pure, for testing.
 */
export function decideNotice(
  notice: Pick<BillingNotice, "kind" | "paymentFailedAt" | "dueAt">,
  stored: { status: string; paymentFailedAt: Date | null; graceEndsAt: Date | null } | null,
  stripeStatus: string,
  now: Date,
  earlierSent: boolean
): NoticeDecision {
  if (!stored) return { send: false, reason: "subscription_missing" };
  if (now.getTime() - notice.dueAt.getTime() > MAX_LATENESS_MS) return { send: false, reason: "too_late" };
  if (notice.kind === "PAYMENT_RECOVERED") {
    if (stripeStatus !== "active") return { send: false, reason: `stripe_status_${stripeStatus}` };
    if (!earlierSent) return { send: false, reason: "no_failure_notice_was_sent" };
    return { send: true };
  }
  if (!isPaymentOutstanding(stripeStatus)) return { send: false, reason: `stripe_status_${stripeStatus}` };
  const sameEpisode = stored.paymentFailedAt?.getTime() === notice.paymentFailedAt.getTime();
  if (!isPaymentOutstanding(stored.status) || !sameEpisode || !stored.graceEndsAt) {
    // Stripe still shows the payment outstanding but our copy has moved on
    // (or not caught up): wait for the event rather than guess.
    return { send: false, reason: "records_differ_from_stripe", retry: true };
  }
  const graceOver = stored.graceEndsAt.getTime() <= now.getTime();
  if (notice.kind === "GRACE_EXPIRED") return graceOver ? { send: true } : { send: false, reason: "grace_not_over", retry: true };
  return graceOver ? { send: false, reason: "grace_already_over" } : { send: true };
}

async function claimDueNotices(now: Date, limit: number): Promise<BillingNotice[]> {
  // The columns are UTC timestamps without a zone: compare in UTC whatever
  // the database session's time zone is.
  const at = now.toISOString();
  const until = new Date(now.getTime() + LOCK_MS).toISOString();
  return prisma.$queryRaw<BillingNotice[]>`
    UPDATE "BillingNotice"
    SET "lockedUntil" = (${until}::timestamptz AT TIME ZONE 'UTC'), "attempts" = "attempts" + 1, "updatedAt" = (${at}::timestamptz AT TIME ZONE 'UTC')
    WHERE "id" IN (
      SELECT "id" FROM "BillingNotice"
      WHERE "status" = 'PENDING'
        AND "dueAt" <= (${at}::timestamptz AT TIME ZONE 'UTC')
        AND ("lockedUntil" IS NULL OR "lockedUntil" < (${at}::timestamptz AT TIME ZONE 'UTC'))
      ORDER BY "dueAt" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING *`;
}

async function close(notice: BillingNotice, status: "SENT" | "SKIPPED" | "FAILED", reason: string | null, extra: Prisma.BillingNoticeUpdateManyMutationInput = {}) {
  const { createAuditEvent } = await import("@/lib/audit");
  await prisma.$transaction(async (tx) => {
    // Only the holder of a still-pending row may close it: a payment that
    // closed it meanwhile wins.
    const { count } = await tx.billingNotice.updateMany({
      where: { id: notice.id, status: "PENDING" },
      data: { status, closedReason: reason, lockedUntil: null, ...extra },
    });
    if (count === 0) return;
    await createAuditEvent({
      tx,
      organizationId: notice.organizationId,
      action: `billing_notice.${status.toLowerCase()}`,
      entityType: "billing_notice",
      entityId: notice.id,
      metadata: { kind: notice.kind, subscriptionId: notice.subscriptionId, reason, recipientCount: (extra.recipientCount as number | undefined) ?? null },
    });
  });
}

async function postpone(notice: BillingNotice, now: Date, error: string) {
  if (notice.attempts >= MAX_ATTEMPTS) return close(notice, "FAILED", "too_many_attempts", { lastError: error.slice(0, 500) });
  const backoff = Math.min(60, 5 * 2 ** (notice.attempts - 1)) * 60 * 1000;
  await prisma.billingNotice.updateMany({
    where: { id: notice.id, status: "PENDING" },
    data: { lockedUntil: new Date(now.getTime() + backoff), lastError: error.slice(0, 500) },
  });
}

export interface BillingNoticeRunSummary {
  enabled: boolean;
  claimed: number;
  sent: number;
  skipped: number;
  postponed: number;
  failed: number;
}

/** The billing-notices job: sends the e-mails that are due. */
export async function processDueBillingNotices(
  options: { now?: Date; limit?: number; stripe?: Stripe } = {}
): Promise<BillingNoticeRunSummary> {
  const summary: BillingNoticeRunSummary = { enabled: billingNoticesEnabled(), claimed: 0, sent: 0, skipped: 0, postponed: 0, failed: 0 };
  if (!summary.enabled) return summary;
  const now = options.now ?? new Date();
  const notices = await claimDueNotices(now, options.limit ?? 25);
  summary.claimed = notices.length;
  if (notices.length === 0) return summary;

  const stripe = options.stripe ?? (await import("@/lib/stripe")).getStripe();
  const { sendEmail } = await import("@/lib/mail");
  const { getServerEnv } = await import("@/lib/env");
  const { SUPPORT_EMAIL } = await import("@/lib/brand");
  const billingUrl = `${getServerEnv().NEXTAUTH_URL.replace(/\/+$/, "")}/settings/billing`;

  for (const notice of notices) {
    try {
      const stored = await prisma.subscription.findUnique({
        where: { id: notice.subscriptionId },
        select: { organizationId: true, stripeSubscriptionId: true, status: true, paymentFailedAt: true, graceEndsAt: true },
      });
      if (!stored || stored.organizationId !== notice.organizationId || !stored.stripeSubscriptionId) {
        await close(notice, "SKIPPED", "subscription_missing");
        summary.skipped++;
        continue;
      }
      let stripeStatus: string;
      try {
        stripeStatus = (await stripe.subscriptions.retrieve(stored.stripeSubscriptionId)).status;
      } catch (error) {
        if ((error as { code?: string }).code === "resource_missing") stripeStatus = "canceled";
        else throw error;
      }
      const earlierSent =
        notice.kind === "PAYMENT_RECOVERED" &&
        (await prisma.billingNotice.count({
          where: { subscriptionId: notice.subscriptionId, paymentFailedAt: notice.paymentFailedAt, status: "SENT", kind: { not: "PAYMENT_RECOVERED" } },
        })) > 0;
      const decision = decideNotice(notice, stored, stripeStatus, now, earlierSent);
      if (!decision.send) {
        if (decision.retry && now.getTime() - notice.dueAt.getTime() <= MAX_LATENESS_MS) {
          await postpone(notice, now, decision.reason);
          summary.postponed++;
        } else {
          await close(notice, "SKIPPED", decision.reason);
          summary.skipped++;
        }
        continue;
      }

      const [organization, settings, recipients] = await Promise.all([
        prisma.organization.findUnique({ where: { id: notice.organizationId }, select: { name: true } }),
        prisma.orgSettings.findUnique({ where: { organizationId: notice.organizationId }, select: { timezone: true } }),
        billingRecipients(notice.organizationId),
      ]);
      if (recipients.length === 0) {
        await close(notice, "SKIPPED", "no_recipients");
        summary.skipped++;
        continue;
      }
      const message = renderBillingNotice(notice.kind, {
        organizationName: organization?.name ?? "your organization",
        graceEndsAt: stored.graceEndsAt ?? notice.graceEndsAt,
        timeZone: settings?.timezone ?? "America/New_York",
        billingUrl,
        supportEmail: SUPPORT_EMAIL,
      });
      const delivered = new Set(notice.deliveredTo);
      let stoppedBy: string | null = null;
      for (const recipient of recipients) {
        if (delivered.has(recipient.userId)) continue;
        // A payment received meanwhile cancels the notice: no further copies.
        const current = await prisma.billingNotice.findUnique({ where: { id: notice.id }, select: { status: true } });
        if (current?.status !== "PENDING") {
          stoppedBy = current?.status ?? "missing";
          break;
        }
        await sendEmail({ to: recipient.email, subject: message.subject, text: message.text });
        delivered.add(recipient.userId);
        await prisma.billingNotice.update({ where: { id: notice.id }, data: { deliveredTo: { push: recipient.userId } } });
      }
      if (stoppedBy) {
        // The cancellation is audited already; this records who had it before.
        const { createAuditEvent } = await import("@/lib/audit");
        await createAuditEvent({
          organizationId: notice.organizationId,
          action: "billing_notice.stopped_part_way",
          entityType: "billing_notice",
          entityId: notice.id,
          metadata: { kind: notice.kind, subscriptionId: notice.subscriptionId, reason: `notice_${stoppedBy.toLowerCase()}`, recipientCount: delivered.size },
        });
        summary.skipped++;
        continue;
      }
      await close(notice, "SENT", null, { sentAt: new Date(), recipientCount: delivered.size });
      summary.sent++;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ event: "billing_notice_failed", noticeId: notice.id, kind: notice.kind, error: text.slice(0, 200) }));
      await postpone(notice, now, text);
      if (notice.attempts >= MAX_ATTEMPTS) summary.failed++;
      else summary.postponed++;
    }
  }
  return summary;
}
