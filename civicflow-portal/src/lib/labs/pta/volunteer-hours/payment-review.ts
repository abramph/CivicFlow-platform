import type { Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { createAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { resolveHouseholdRequirement } from "./assignments";
import { getHouseholdLedgerTotals } from "./ledger";
import { StripeAccountLost } from "./payment-pages";

type Household = { organizationId: string; requirementPeriodId: string; householdId: string };

/** Puts a payment on the officers' review list, once. Nothing is refunded automatically. */
export async function flagPayment(
  input: Household & { description: string; sourceType: string; sourceId: string },
  tx?: Prisma.TransactionClient
): Promise<void> {
  if (!tx) return prisma.$transaction((t) => flagPayment(input, t));
  const db = tx;
  const { organizationId, requirementPeriodId, householdId, description, sourceType, sourceId } = input;
  const flagType = "PAYMENT_NEEDS_REVIEW" as const;
  // The webhook and the daily check can find the same problem at the same moment.
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`volunteer-flag:${organizationId}:${sourceType}:${sourceId}`}, 0))`;
  const existing = await db.ptaVolunteerReviewFlag.findFirst({
    where: { organizationId, flagType, sourceType, sourceId },
    select: { id: true },
  });
  if (existing) return;
  const flag = await db.ptaVolunteerReviewFlag.create({
    data: { organizationId, requirementPeriodId, householdId, flagType, description, sourceType, sourceId },
  });
  await createAuditEvent({
    organizationId,
    action: "pta.volunteer_hours.review_flag_created",
    entityType: "pta_volunteer_review_flag",
    entityId: flag.id,
    metadata: { flagType, householdId },
    tx,
  });
}

export const UNCHECKED = "paymentUnchecked";

/** Runs a check of an earlier payment. If its Stripe account is gone, officers are told before the error goes on. */
export async function checkingPayment<T>(payment: Household & { id: string; providerSessionId: string | null }, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof StripeAccountLost && payment.providerSessionId) {
      const { organizationId, requirementPeriodId, householdId } = payment;
      await flagPayment({
        organizationId,
        requirementPeriodId,
        householdId,
        description: `A payment this family started can't be checked, because the Stripe account it used is no longer connected. The family can't pay again until an officer settles it under "Payments to settle" (payment ${payment.id}).`,
        sourceType: UNCHECKED,
        sourceId: payment.providerSessionId,
      });
    }
    throw error;
  }
}

export const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export async function minutesRequired({ organizationId, requirementPeriodId, householdId }: Household) {
  const requirement = await resolveHouseholdRequirement(organizationId, requirementPeriodId, householdId);
  return requirement.exempt ? 0 : requirement.requiredMinutes;
}

/**
 * A family may be due a refund if it paid for hours it didn't owe. Saved
 * together with the credit, so that one can't happen without the other.
 * A full buyout has a fixed price and always covers the whole requirement,
 * so extra hours alone mean nothing there.
 */
export async function flagIfPaidTooMuch(
  purchase: Household & { id: string; totalCents: number; hoursElectedMinutes: number; electionType: string; createdAt: Date },
  requiredMinutes: number,
  tx: Prisma.TransactionClient
) {
  const { organizationId, requirementPeriodId, householdId } = purchase;
  const household = { organizationId, requirementPeriodId, householdId };
  const totals = await getHouseholdLedgerTotals(organizationId, requirementPeriodId, householdId, tx);
  const satisfied = totals.verifiedMinutes + totals.purchasedMinutes + totals.creditMinutes + totals.waivedMinutes;
  const owedBefore = requiredMinutes - (satisfied - purchase.hoursElectedMinutes);
  const paidMeanwhile = await tx.ptaVolunteerBuyoutPurchase.findFirst({
    where: { ...household, id: { not: purchase.id }, status: "COMPLETED", completedAt: { gt: purchase.createdAt } },
    select: { id: true },
  });
  const charged = await tx.ptaVolunteerAssessmentCharge.findFirst({ where: { ...household, status: { not: "VOID" } }, select: { id: true } });

  const tooMany = purchase.electionType === "FULL_BUYOUT" ? owedBefore <= 0 || Boolean(paidMeanwhile) : owedBefore < purchase.hoursElectedMinutes;
  const reason = charged
    ? `the family was also billed for leftover hours (charge ${charged.id})`
    : tooMany
      ? "the family had already covered some or all of these hours, so it may be a second payment"
      : null;
  if (!reason) return;
  await flagPayment(
    {
      ...household,
      description: `Check this family's payment of ${dollars(purchase.totalCents)}: ${reason}. The hours are credited; nothing was refunded. Refund purchase ${purchase.id} if it isn't needed.`,
      sourceType: "buyoutPurchase",
      sourceId: purchase.id,
    },
    tx
  );
}

/** Money returned in Stripe itself, not through Unestra: the hours or the charge may need correcting. */
export async function flagMoneyReturned(input: {
  organizationId: string;
  stripeConnectedAccountId: string;
  providerPaymentIntentId: string;
  returnedCents: number;
  /** The bank took the money back, or the cardholder disputes the payment. */
  disputeId?: string;
}) {
  const { returnedCents, disputeId, ...payment } = input;
  const purchase = await prisma.ptaVolunteerBuyoutPurchase.findFirst({ where: payment });
  const charge = purchase ? null : await prisma.ptaVolunteerAssessmentCharge.findFirst({ where: payment });
  const paid = purchase ?? charge;
  if (!paid) return;
  const recordedCents = purchase ? purchase.refundedAmountCents : charge!.refundedCents;
  const name = `${purchase ? "purchase" : "charge"} ${paid.id}`;
  if (disputeId) {
    await flagPayment({
      organizationId: paid.organizationId,
      requirementPeriodId: paid.requirementPeriodId,
      householdId: paid.householdId,
      description: `The bank returned or disputes ${dollars(returnedCents)} for ${name}. Check it in Stripe, and whether the family's hours or balance need correcting.`,
      sourceType: "stripeDispute",
      sourceId: disputeId,
    });
    return;
  }
  if (returnedCents <= recordedCents) return;
  await flagPayment({
    organizationId: paid.organizationId,
    requirementPeriodId: paid.requirementPeriodId,
    householdId: paid.householdId,
    description: `Stripe shows ${dollars(returnedCents)} refunded for ${name}, but ${dollars(recordedCents)} is recorded here. Check whether the family's hours or balance need correcting.`,
    sourceType: "stripeRefund",
    sourceId: `${input.providerPaymentIntentId}:${returnedCents}`,
  });
}

/** Stripe accepted a refund, the hours were taken back, and later the bank refused it: the family has neither. */
export async function flagRefundFailed(input: { organizationId: string; refundId: string; cents: number }) {
  const entry = await prisma.ptaVolunteerLedgerEntry.findFirst({
    where: { organizationId: input.organizationId, sourceType: "buyoutPurchaseRefundPayment", sourceId: input.refundId },
    select: { organizationId: true, requirementPeriodId: true, householdId: true },
  });
  if (!entry) return;
  await flagPayment({
    ...entry,
    description: `A refund of ${dollars(input.cents)} (${input.refundId}) failed after it was recorded: the family didn't get the money, but its hours were taken back. Record it as failed under "Payments to settle", which gives the hours back; then refund it again or pay it another way.`,
    sourceType: "stripeRefundFailed",
    sourceId: input.refundId,
  });
}

/** Finds refunds and disputes of one payment that Unestra was never told about. */
export async function checkMoneyReturned(payment: { organizationId: string; stripeConnectedAccountId: string; providerPaymentIntentId: string }, stripe: Stripe) {
  const { organizationId, stripeConnectedAccountId, providerPaymentIntentId } = payment;
  const query = { payment_intent: providerPaymentIntentId, limit: 100 };
  const account = { stripeAccount: stripeConnectedAccountId };
  let returnedCents = 0;
  for (const refund of (await stripe.refunds.list(query, account)).data) {
    if (refund.status === "failed" || refund.status === "canceled") await flagRefundFailed({ organizationId, refundId: refund.id, cents: refund.amount });
    else returnedCents += refund.amount;
  }
  const returned = { organizationId, stripeConnectedAccountId, providerPaymentIntentId };
  if (returnedCents > 0) await flagMoneyReturned({ ...returned, returnedCents });
  for (const dispute of (await stripe.disputes.list(query, account)).data) {
    await flagMoneyReturned({ ...returned, returnedCents: dispute.amount, disputeId: dispute.id });
  }
}

/**
 * A volunteer payment that the webhook's own checks refused (wrong amount,
 * account or currency). Nothing is credited; the officers are told, as they
 * are when the purchase or charge itself refuses a payment.
 */
export async function flagVolunteerPaymentNotCredited(input: {
  organizationId: string;
  metadata: Record<string, string> | null | undefined;
  amountTotalCents: number;
  providerPaymentIntentId: string | null;
  providerSessionId: string;
  reason: string;
}) {
  const { organizationId, metadata } = input;
  const purchaseId = metadata?.paymentType === "pta-volunteer-buyout" ? metadata.buyoutPurchaseId : undefined;
  const chargeId = metadata?.paymentType === "pta-volunteer-assessment" ? metadata.assessmentChargeId : undefined;
  const purchase = purchaseId ? await prisma.ptaVolunteerBuyoutPurchase.findFirst({ where: { id: purchaseId, organizationId } }) : null;
  const charge = !purchase && chargeId ? await prisma.ptaVolunteerAssessmentCharge.findFirst({ where: { id: chargeId, organizationId } }) : null;
  const paid = purchase ?? charge;
  if (!paid) return;
  await flagPayment({
    organizationId,
    requirementPeriodId: paid.requirementPeriodId,
    householdId: paid.householdId,
    description: `Stripe received ${dollars(input.amountTotalCents)} for ${purchase ? "purchase" : "charge"} ${paid.id}, but it could not be credited (${input.reason}). Check payment ${input.providerPaymentIntentId ?? input.providerSessionId} in Stripe; it may need a refund.`,
    sourceType: purchase ? "buyoutPurchase" : "assessmentPaymentSession",
    sourceId: purchase ? purchase.id : input.providerSessionId,
  });
}

export const STRIPE_CONFIRMED = "pta.volunteer_hours.payment_confirmed_by_stripe";

/**
 * Stripe has now told us about a payment that an officer entered while Stripe
 * couldn't be asked. Kept as an audit row when it is the same payment; put on
 * the review list when Stripe names a different one. Says whether it was such a payment.
 */
export async function noteStripeConfirmation(input: Household & {
  entityType: "pta_volunteer_buyout_purchase" | "pta_volunteer_assessment_charge";
  id: string;
  enteredPaymentId: string | null;
  stripePaymentId: string | null;
}) {
  const { organizationId, requirementPeriodId, householdId, entityType, id, enteredPaymentId, stripePaymentId } = input;
  if (!stripePaymentId) return false;
  // Stripe's message and the daily check can arrive together.
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`volunteer-confirm:${organizationId}:${id}`}, 0))`;
    const settled = await tx.auditEvent.findMany({ where: { organizationId, action: "pta.volunteer_hours.payment_settled", resourceId: id }, select: { after: true } });
    const byOfficer = settled.some((e) => {
      const after = e.after as { settledBy?: string; result?: string } | null;
      return after?.settledBy === "officer" && after.result === "PAID";
    });
    if (!byOfficer) return false;
    if (stripePaymentId !== enteredPaymentId) {
      await flagPayment(
        {
          organizationId,
          requirementPeriodId,
          householdId,
          description: `Stripe confirms payment ${stripePaymentId} for ${entityType === "pta_volunteer_buyout_purchase" ? "purchase" : "charge"} ${id}, but an officer entered ${enteredPaymentId}. Check which payment it is, and whether one needs a refund.`,
          sourceType: "paymentIdMismatch",
          sourceId: id,
        },
        tx
      );
      return true;
    }
    const done = await tx.auditEvent.findFirst({ where: { organizationId, action: STRIPE_CONFIRMED, resourceId: id }, select: { id: true } });
    if (!done) await createAuditEvent({ organizationId, action: STRIPE_CONFIRMED, entityType, entityId: id, metadata: { stripePaymentId }, tx });
    return true;
  });
}

/**
 * Closes answers still waiting for a second officer about a payment or refund
 * that has just been settled another way (Stripe, the daily check, an offline
 * record), so that they neither block a new answer nor change it twice.
 */
export async function supersedePendingResolutions(
  db: Prisma.TransactionClient,
  input: { organizationId: string; action: "PAYMENT" | "REFUND"; targetId: string; reason: string }
) {
  const open = await db.ptaVolunteerPaymentResolution.findMany({
    where: { organizationId: input.organizationId, action: input.action, targetId: input.targetId, status: "PENDING" },
    select: { id: true },
  });
  for (const { id } of open) {
    const { count } = await db.ptaVolunteerPaymentResolution.updateMany({
      where: { id, status: "PENDING" },
      data: { status: "SUPERSEDED", decidedAt: new Date(), decisionNotes: input.reason },
    });
    if (count === 0) continue;
    await createAuditEvent({
      organizationId: input.organizationId,
      action: "pta.volunteer_hours.payment_resolution_superseded",
      entityType: "pta_volunteer_payment_resolution",
      entityId: id,
      metadata: { reason: input.reason },
      tx: db,
    });
  }
}
