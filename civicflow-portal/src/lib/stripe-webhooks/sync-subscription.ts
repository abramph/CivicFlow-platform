import type Stripe from "stripe";
import type { SubscriptionStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { inGrace, nextGrace } from "@/lib/billing/grace";
import { closePendingNotices, planGraceNotices, planRecoveryNotice } from "@/lib/billing/notices";
import { getPlan } from "@/lib/plans";
import { SMS_ADDON } from "@/lib/sms-pricing";
import { isSeatPriceId, isSmsAddOnPriceId, planFromPriceId } from "@/lib/stripe";

/**
 * Brings our copy of a subscription — plan, seats, status, text add-on — in
 * line with Stripe.
 *
 * It always asks Stripe for the subscription as it is NOW and never uses the
 * copy inside the event. Stripe does not promise to deliver events in order,
 * so an event only tells us that something changed; a late one then simply
 * re-reads the current state. Safe to run any number of times.
 */

function mapSubscriptionStatus(status: Stripe.Subscription.Status): SubscriptionStatus {
  if (status === "active") return "active";
  if (status === "trialing") return "trialing";
  if (status === "past_due") return "past_due";
  if (status === "unpaid") return "unpaid";
  return "cancelled";
}

const toDate = (seconds: number | null | undefined) => (seconds ? new Date(seconds * 1000) : null);

export interface ReadSubscription {
  subscription: Stripe.Subscription;
  /** Database time just before Stripe was asked. */
  askedAt: Date;
}

export async function readSubscription(stripe: Stripe, id: string, lastKnown?: Stripe.Subscription): Promise<ReadSubscription> {
  const [{ now }] = await prisma.$queryRaw<{ now: Date }[]>`SELECT (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) AS now`;
  try {
    return { subscription: await stripe.subscriptions.retrieve(id), askedAt: now };
  } catch (error) {
    // Gone from Stripe altogether: its deletion event is the last word.
    if (lastKnown && (error as { code?: string }).code === "resource_missing") return { subscription: lastKnown, askedAt: now };
    throw error;
  }
}

async function resolveOrgId(sub: Stripe.Subscription, customerId: string | null): Promise<string | null> {
  if (sub.metadata?.organizationId) return sub.metadata.organizationId;
  const existing = await prisma.subscription.findFirst({
    where: { OR: [{ stripeSubscriptionId: sub.id }, ...(customerId ? [{ stripeCustomerId: customerId }] : [])] },
    select: { organizationId: true },
  });
  return existing?.organizationId ?? null;
}

/** The plan, seats and add-on an actual Stripe subscription stands for. */
export function interpretSubscription(sub: Stripe.Subscription) {
  let priceId: string | null = null;
  let additionalSeats = 0;
  for (const item of sub.items.data) {
    const id = item.price?.id;
    if (!id || isSmsAddOnPriceId(id)) continue;
    if (isSeatPriceId(id)) additionalSeats += item.quantity ?? 0;
    else if (!priceId) priceId = id;
  }
  const knownPlan = priceId ? planFromPriceId(priceId) : null;
  const plan = knownPlan ?? "essential";
  return {
    priceId,
    plan,
    unknownPrice: priceId !== null && knownPlan === null,
    seatLimit: getPlan(plan).includedSeats + additionalSeats,
    status: mapSubscriptionStatus(sub.status),
    smsItem: sub.items.data.find((item) => item.price?.id && isSmsAddOnPriceId(item.price.id)) ?? null,
  };
}

export type SyncResult =
  | { outcome: "synced"; orgId: string; record: { id: string; status: SubscriptionStatus }; unknownPrice: boolean }
  | { outcome: "stale"; orgId: string }
  | { outcome: "unmatched" }
  /** A member's recurring gift, which is never an organization's plan. */
  | { outcome: "giving" };

export async function syncSubscription({ subscription: sub, askedAt }: ReadSubscription, orgIdOverride?: string): Promise<SyncResult> {
  if (sub.metadata?.paymentType === "giving-recurring") return { outcome: "giving" };
  const stripeCustomerId = typeof sub.customer === "string" ? sub.customer : (sub.customer?.id ?? null);
  const orgId = orgIdOverride ?? (await resolveOrgId(sub, stripeCustomerId));
  if (!orgId) return { outcome: "unmatched" };
  // An organization that has been deleted can't be updated; trying would fail
  // on every retry. It goes to the review list instead.
  if (!(await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true } }))) return { outcome: "unmatched" };

  const { priceId, plan, seatLimit, status, smsItem, unknownPrice } = interpretSubscription(sub);
  const isActive = status === "active" || status === "trialing";
  const currentPeriodStart = toDate(sub.current_period_start);
  const currentPeriodEnd = toDate(sub.current_period_end);

  return prisma.$transaction(async (tx): Promise<SyncResult> => {
    // One billing change per organization at a time, all of it or none of it.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`billing:${orgId}`}, 0))`;

    const existing = await tx.subscription.findUnique({
      where: { stripeSubscriptionId: sub.id },
      select: { stripeSyncedAt: true, status: true, graceEndsAt: true, paymentFailedAt: true },
    });
    if (existing?.stripeSyncedAt && existing.stripeSyncedAt > askedAt) return { outcome: "stale", orgId };

    // Seven days of grace after a failed renewal; repeated notices never extend it.
    const grace = nextGrace(status, existing, askedAt);
    // Paid, or within its grace period. Otherwise the subscription is
    // suspended (or ended): the organization keeps its plan on record and all
    // of its data, and the access gate (subscription-gate.ts) refuses access
    // until it is paid. There is no free plan to move it to.
    const entitled = isActive || inGrace({ status, graceEndsAt: grace.data.graceEndsAt }, askedAt);

    const data = {
      stripeCustomerId,
      stripePriceId: priceId,
      plan,
      status,
      currentPeriodStart,
      currentPeriodEnd,
      cancelAtPeriodEnd: status === "cancelled" ? false : Boolean(sub.cancel_at_period_end),
      stripeSyncedAt: askedAt,
      graceEndsAt: grace.data.graceEndsAt,
      paymentFailedAt: grace.data.paymentFailedAt,
    };
    const record = await tx.subscription.upsert({
      where: { stripeSubscriptionId: sub.id },
      create: { organizationId: orgId, stripeSubscriptionId: sub.id, ...data },
      update: data,
      select: { id: true, status: true },
    });

    // The e-mails a failed renewal leads to are planned here, in the same
    // transaction, and sent later by the billing-notices job.
    if (grace.started) {
      await closePendingNotices(tx, record.id, "new_payment_failure");
      await planGraceNotices(tx, { organizationId: orgId, subscriptionId: record.id, ...grace.started });
    } else if (grace.recovered) {
      await closePendingNotices(tx, record.id, "payment_recovered");
      await planRecoveryNotice(tx, { organizationId: orgId, subscriptionId: record.id, paymentFailedAt: grace.recovered.paymentFailedAt, now: askedAt });
    } else if (grace.ended) {
      await closePendingNotices(tx, record.id, `subscription_${status}`);
    }

    // An organization can have old subscriptions beside its current one. The
    // end of an old one must not take away what the current one pays for.
    const current = entitled
      ? null
      : await tx.subscription.findFirst({
          where: { organizationId: orgId, status: { in: ["active", "trialing"] }, NOT: { stripeSubscriptionId: sub.id } },
          select: { id: true },
        });
    if (current) return { outcome: "synced", orgId, record, unknownPrice };

    // The plan the organization pays (or paid) for stays on record whether or
    // not it is entitled right now; entitlement is decided by the gate.
    await tx.organization.update({
      where: { id: orgId },
      data: { plan, seatLimit },
    });

    // The text add-on follows Stripe too, even when it was changed in the
    // Stripe dashboard. It is billed on this subscription, so it is part of it
    // while the subscription exists and ends with it. Whether texts may be
    // sent right now also depends on the subscription being paid or in grace:
    // see getSmsEntitlement() in src/lib/sms-entitlement.ts.
    const smsActive = Boolean(smsItem) && status !== "cancelled";
    const sms = await tx.organizationSmsSettings.findUnique({ where: { organizationId: orgId } });
    const rolledOver =
      !sms?.smsBillingPeriodStart || (currentPeriodStart && sms.smsBillingPeriodStart.getTime() !== currentPeriodStart.getTime());
    await tx.organizationSmsSettings.upsert({
      where: { organizationId: orgId },
      create: {
        organizationId: orgId,
        smsAddOnActive: smsActive,
        smsMonthlyLimit: smsActive ? SMS_ADDON.includedMessagesPerMonth : 0,
        smsOverageRateCents: SMS_ADDON.overageRateCents,
        smsBillingPeriodStart: currentPeriodStart,
        smsBillingPeriodEnd: currentPeriodEnd,
        stripeSmsSubscriptionItemId: smsActive ? (smsItem?.id ?? null) : null,
      },
      update: {
        smsAddOnActive: smsActive,
        smsMonthlyLimit: smsActive ? SMS_ADDON.includedMessagesPerMonth : (sms?.smsMonthlyLimit ?? 0),
        stripeSmsSubscriptionItemId: smsActive ? (smsItem?.id ?? null) : null,
        ...(rolledOver ? { smsUsedThisPeriod: 0, smsBillingPeriodStart: currentPeriodStart, smsBillingPeriodEnd: currentPeriodEnd } : {}),
      },
    });
    return { outcome: "synced", orgId, record, unknownPrice };
  });
}
