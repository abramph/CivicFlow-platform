import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { createAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { stripeForAccount } from "./payment-pages";
import { dollars, flagPayment } from "./payment-review";
import { PtaError } from "../errors";
import { adjustPtaVolunteerHourEntry } from "../volunteers";
import { resolveHouseholdRequirement } from "./assignments";
import { getHouseholdLedgerTotals, postLedgerEntry } from "./ledger";

/**
 * Corrections, reversals & refunds (spec §21) — VH-H. THE RULE throughout:
 * a correction never auto-charges, a refund never auto-issues without an
 * explicit admin action, and every case that could create a financial
 * surprise surfaces a PtaVolunteerReviewFlag for a human instead of
 * resolving itself. Nothing here mutates a prior record — every function
 * either delegates to an existing append-only correction path
 * (adjustPtaVolunteerHourEntry) or posts a new, separate ledger entry.
 */

async function createReviewFlag(input: {
  organizationId: string;
  requirementPeriodId: string;
  householdId: string;
  flagType: "CORRECTION_AFTER_ASSESSMENT_POSTED" | "POTENTIAL_OVERPAYMENT_AFTER_REQUIREMENT_REDUCED" | "REFUND_CREATES_DEFICIT";
  description: string;
  sourceType?: string | null;
  sourceId?: string | null;
}) {
  const flag = await prisma.ptaVolunteerReviewFlag.create({
    data: {
      organizationId: input.organizationId,
      requirementPeriodId: input.requirementPeriodId,
      householdId: input.householdId,
      flagType: input.flagType,
      description: input.description,
      sourceType: input.sourceType ?? null,
      sourceId: input.sourceId ?? null,
    },
  });
  await createAuditEvent({
    organizationId: input.organizationId,
    action: "pta.volunteer_hours.review_flag_created",
    entityType: "pta_volunteer_review_flag",
    entityId: flag.id,
    metadata: { flagType: input.flagType, householdId: input.householdId },
  });
  return flag;
}

/**
 * Corrects/reverses an already-approved hour entry via the existing
 * append-only adjustment path (which also mirrors a CORRECTED ledger entry
 * — see VH-D's wiring in volunteers.ts). If the household already has a
 * POSTED assessment charge for the applicable period, the correction still
 * proceeds (recalculating totals) but is flagged for administrator review
 * rather than triggering any automatic supplemental charge or refund.
 */
export async function reverseHourEntry(
  organizationId: string,
  entryId: string,
  minuteAdjustment: number,
  reason: string,
  actor: { userId: string; userEmail?: string | null }
) {
  const entry = await adjustPtaVolunteerHourEntry(organizationId, entryId, minuteAdjustment, reason, actor.userId, actor.userEmail);

  let flagged = false;
  if (entry.householdId) {
    const postedCharge = await prisma.ptaVolunteerAssessmentCharge.findFirst({
      where: { organizationId, householdId: entry.householdId },
    });
    if (postedCharge) {
      await createReviewFlag({
        organizationId,
        requirementPeriodId: postedCharge.requirementPeriodId,
        householdId: entry.householdId,
        flagType: "CORRECTION_AFTER_ASSESSMENT_POSTED",
        description: `Hour entry ${entryId} was adjusted by ${minuteAdjustment} minutes after an assessment was already posted for this family. Review whether a supplemental adjustment is warranted — nothing was charged or refunded automatically.`,
        sourceType: "hourEntry",
        sourceId: entryId,
      });
      flagged = true;
    }
  }

  return { entry, flagged };
}

export interface RefundPurchasedHoursResult {
  refundedMinutes: number;
  refundedAmountCents: number;
  deficitWarning: boolean;
}

/** The two ledger lines of a refund, linked to the purchase they reverse. Posting the same refund twice changes nothing. */
export async function postRefund(
  purchase: { id: string; organizationId: string; requirementPeriodId: string; householdId: string },
  refund: { minutes: number; cents: number; sourceId: string; reason: string; userId: string; /** When Stripe made it; now if left out. */ at?: Date },
  tx: Prisma.TransactionClient
) {
  const { organizationId, requirementPeriodId, householdId } = purchase;
  const reversed = await tx.ptaVolunteerLedgerEntry.findFirst({
    where: { organizationId, entryType: "PURCHASE", sourceType: "buyoutPurchase", sourceId: purchase.id },
    select: { id: true },
  });
  const entry = {
    organizationId,
    requirementPeriodId,
    householdId,
    amountCents: refund.cents,
    approvalStatus: "APPROVED" as const,
    sourceId: refund.sourceId,
    reason: refund.reason,
    createdByUserId: refund.userId,
    reversalOfId: reversed?.id ?? null,
    effectiveDate: refund.at,
    tx,
  };
  await postLedgerEntry({
    ...entry,
    entryType: "PURCHASE_REFUND",
    minutes: refund.minutes,
    sourceType: "buyoutPurchaseRefund",
    description: `Refund of ${(refund.minutes / 60).toString()}h / ${dollars(refund.cents)}`,
  });
  await postLedgerEntry({ ...entry, entryType: "REFUND", sourceType: "buyoutPurchaseRefundPayment" });
}

/** What is counted as refunded on a purchase but missing from the ledger: a refund that stopped halfway. */
export async function unfinishedRefund(
  purchase: { id: string; organizationId: string; refundedMinutes: number; refundedAmountCents: number },
  db: Prisma.TransactionClient = prisma
) {
  const entries = await db.ptaVolunteerLedgerEntry.findMany({
    where: {
      organizationId: purchase.organizationId,
      entryType: { in: ["PURCHASE_REFUND", "REFUND"] },
      reversalOf: { sourceType: "buyoutPurchase", sourceId: purchase.id },
    },
    select: { entryType: true, minutes: true, amountCents: true },
  });
  const cents = purchase.refundedAmountCents - entries.filter((e) => e.entryType === "REFUND").reduce((sum, e) => sum + (e.amountCents ?? 0), 0);
  const minutes = purchase.refundedMinutes - entries.filter((e) => e.entryType === "PURCHASE_REFUND").reduce((sum, e) => sum + e.minutes, 0);
  return cents > 0 || minutes > 0 ? { cents, minutes } : null;
}

/**
 * Reverses a purchased-hour credit — full or partial. Stripe-paid purchases
 * are refunded through Stripe against the SAME connected account that owns
 * the original charge (never the org's current settings); offline-paid
 * purchases are refunded as a pure record with no provider call. Marks the
 * refund only on Stripe's synchronous "succeeded" response — this program
 * deliberately does not add a charge.refunded webhook confirmation path in
 * V1 (documented simplification, same posture as VH-F's checkout-time rate
 * lock); a refund that comes back non-succeeded is recorded as attempted
 * but not yet confirmed, matching how giving/refunds.ts treats the
 * non-synchronous case.
 */
export async function refundPurchasedHours(
  organizationId: string,
  purchaseId: string,
  input: {
    refundMinutes: number;
    refundAmountCents: number;
    /** What the officer saw as refunded so far, so that a second press can't refund again. */
    refundedSoFarCents: number;
    reason: string;
  },
  actor: { userId: string; userEmail?: string | null }
): Promise<RefundPurchasedHoursResult> {
  if (!input.reason.trim()) throw new PtaError("PTA_VALIDATION_ERROR", "A reason is required to refund purchased hours.");
  if (input.refundMinutes <= 0 || input.refundAmountCents <= 0) {
    throw new PtaError("PTA_VALIDATION_ERROR", "Refund minutes and amount must both be greater than zero.");
  }

  const purchase = await prisma.ptaVolunteerBuyoutPurchase.findFirst({ where: { id: purchaseId, organizationId } });
  if (!purchase) throw new PtaError("PTA_VALIDATION_ERROR", "Purchase not found in this organization.");
  const own = await prisma.ptaHouseholdAdult.findFirst({ where: { organizationId, householdId: purchase.householdId, userId: actor.userId }, select: { id: true } });
  if (own) throw new PtaError("PTA_SELF_APPROVAL_FORBIDDEN", "You can't refund a payment of your own family. Ask another authorized officer.");
  if (purchase.status !== "COMPLETED" && purchase.status !== "REFUNDED") {
    throw new PtaError("PTA_VALIDATION_ERROR", "Only a completed purchase can be refunded.");
  }
  const remainingRefundableMinutes = purchase.hoursElectedMinutes - purchase.refundedMinutes;
  const remainingRefundableCents = purchase.totalCents - purchase.refundedAmountCents;
  if (input.refundMinutes > remainingRefundableMinutes) {
    throw new PtaError("PTA_VALIDATION_ERROR", `Cannot refund more than the ${remainingRefundableMinutes} minutes still refundable.`);
  }
  if (input.refundAmountCents > remainingRefundableCents) {
    throw new PtaError("PTA_VALIDATION_ERROR", `Cannot refund more than the $${(remainingRefundableCents / 100).toFixed(2)} still refundable.`);
  }

  if (purchase.paymentMethod === "STRIPE" && (!purchase.providerPaymentIntentId || !purchase.stripeConnectedAccountId)) {
    throw new PtaError("PTA_VALIDATION_ERROR", "This Stripe purchase is missing payment details and cannot be refunded here.");
  }

  const changed = () =>
    new PtaError("PTA_VOLUNTEER_CHECKOUT_IN_PROGRESS", "This purchase was just refunded or changed. Reload the page and check it first.");
  if (purchase.refundedAmountCents !== input.refundedSoFarCents) throw changed();

  if (purchase.refundedAmountCents > 0 && (await unfinishedRefund(purchase))) {
    throw new PtaError("PTA_VOLUNTEER_CHECKOUT_IN_PROGRESS", "An earlier refund of this purchase is unfinished. Settle that one first, under \"Payments to settle\".");
  }

  const refundKey = `${purchase.id}:${randomUUID()}`;
  const full = purchase.refundedMinutes + input.refundMinutes >= purchase.hoursElectedMinutes;
  const reserve = async (db: Prisma.TransactionClient) => {
    const { count } = await db.ptaVolunteerBuyoutPurchase.updateMany({
      where: {
        id: purchase.id,
        status: purchase.status,
        refundedMinutes: purchase.refundedMinutes,
        refundedAmountCents: purchase.refundedAmountCents,
      },
      data: {
        refundedMinutes: { increment: input.refundMinutes },
        refundedAmountCents: { increment: input.refundAmountCents },
        status: full ? "REFUNDED" : purchase.status,
      },
    });
    if (count === 0) throw changed();
  };
  const post = (sourceId: string, tx: Prisma.TransactionClient) =>
    postRefund(purchase, { minutes: input.refundMinutes, cents: input.refundAmountCents, sourceId, reason: input.reason, userId: actor.userId }, tx);

  if (purchase.paymentMethod === "STRIPE" && purchase.providerPaymentIntentId && purchase.stripeConnectedAccountId) {
    const stripe = await stripeForAccount(purchase.stripeConnectedAccountId);
    const account = { stripeAccount: purchase.stripeConnectedAccountId };
    const listRefunds = async () =>
      (await stripe.refunds.list({ payment_intent: purchase.providerPaymentIntentId!, limit: 100 }, account)).data.filter(
        (r) => r.status !== "failed" && r.status !== "canceled"
      );

    // Someone may have refunded in Stripe itself.
    const alreadyCents = (await listRefunds()).reduce((sum, r) => sum + r.amount, 0);
    if (alreadyCents > purchase.refundedAmountCents) {
      throw new PtaError(
        "PTA_VALIDATION_ERROR",
        `Stripe already shows $${(alreadyCents / 100).toFixed(2)} refunded for this payment, more than is recorded here. Check it in Stripe first.`
      );
    }

    // Set the amount aside before asking Stripe.
    await reserve(prisma);
    const flag = (problem: string) =>
      flagPayment({
        organizationId,
        requirementPeriodId: purchase.requirementPeriodId,
        householdId: purchase.householdId,
        description: `A refund of ${dollars(input.refundAmountCents)} for purchase ${purchase.id} needs checking: ${problem}.`,
        sourceType: "buyoutRefund",
        sourceId: refundKey,
      });

    let refundId: string;
    try {
      const refund = await stripe.refunds.create(
        {
          payment_intent: purchase.providerPaymentIntentId,
          amount: input.refundAmountCents,
          metadata: { organizationId, purchaseId: purchase.id, refundKey, paymentType: "pta-volunteer-buyout-refund" },
        },
        { ...account, idempotencyKey: `pta-volunteer-buyout-refund:${refundKey}` }
      );
      if (refund.status === "failed" || refund.status === "canceled") {
        throw Object.assign(new PtaError("PTA_VALIDATION_ERROR", "Stripe could not make this refund."), { statusCode: 400 });
      }
      refundId = refund.id;
    } catch (error) {
      const refused = Number((error as { statusCode?: number } | null)?.statusCode);
      if (refused >= 400 && refused < 500 && refused !== 409) {
        // Stripe said no, so nothing was refunded.
        await prisma.ptaVolunteerBuyoutPurchase.updateMany({
          where: { id: purchase.id },
          data: {
            refundedMinutes: { decrement: input.refundMinutes },
            refundedAmountCents: { decrement: input.refundAmountCents },
            status: "COMPLETED",
          },
        });
        throw error;
      }
      // No clear answer. Look for this very refund before deciding.
      const found = (await listRefunds().catch(() => [])).find((r) => r.metadata?.refundKey === refundKey);
      if (!found) {
        await flag("Stripe gave no clear answer, so it may or may not have been sent. Until that is settled it counts as refunded, and the hours are still credited");
        throw error;
      }
      refundId = found.id;
    }

    try {
      await prisma.$transaction((tx) => post(refundId, tx));
    } catch (error) {
      await flag("Stripe sent it, but the hours could not be taken back").catch(() => null);
      throw error;
    }
  } else {
    await prisma.$transaction(async (tx) => {
      await reserve(tx);
      await post(`offline-refund-${refundKey}`, tx);
    });
  }

  // spec §21: "warn administrators if the refund creates a deficit" — the
  // household now needs to make up hours it previously had covered by this
  // purchase. Never blocks the refund; purely informational.
  const requirement = await resolveHouseholdRequirement(organizationId, purchase.requirementPeriodId, purchase.householdId);
  const totals = await getHouseholdLedgerTotals(organizationId, purchase.requirementPeriodId, purchase.householdId);
  const remainingMinutes = Math.max(
    0,
    requirement.requiredMinutes - totals.verifiedMinutes - totals.purchasedMinutes - totals.creditMinutes - totals.waivedMinutes
  );
  const deficitWarning = remainingMinutes > 0;
  if (deficitWarning) {
    await createReviewFlag({
      organizationId,
      requirementPeriodId: purchase.requirementPeriodId,
      householdId: purchase.householdId,
      flagType: "REFUND_CREATES_DEFICIT",
      description: `Refunding ${(input.refundMinutes / 60).toString()}h from purchase ${purchase.id} leaves this family with ${(remainingMinutes / 60).toString()}h still required.`,
      sourceType: "buyoutPurchase",
      sourceId: purchase.id,
    });
  }

  await createAuditEvent({
    organizationId,
    actorUserId: actor.userId,
    actorEmail: actor.userEmail ?? null,
    action: "pta.volunteer_hours.purchase_refunded",
    entityType: "pta_volunteer_buyout_purchase",
    entityId: purchase.id,
    metadata: { refundMinutes: input.refundMinutes, refundAmountCents: input.refundAmountCents, reason: input.reason, deficitWarning },
  });

  return { refundedMinutes: input.refundMinutes, refundedAmountCents: input.refundAmountCents, deficitWarning };
}

export interface OverpaymentCheckResult {
  overpaymentDetected: boolean;
  requiredMinutes: number;
  satisfiedMinutes: number;
  excessMinutes: number;
}

/**
 * spec §21: "if a requirement is reduced after payment, show potential
 * excess purchased hours or overpayment... require administrator review...
 * do not issue an automatic refund without authorization." Called
 * explicitly (from the assignment-rules UI, after an admin creates a
 * requirement-reducing HOUSEHOLD assignment) rather than wired into
 * assignments.ts itself, keeping VH-B's tested create path untouched.
 */
export async function checkForOverpaymentAfterRequirementChange(
  organizationId: string,
  periodId: string,
  householdId: string
): Promise<OverpaymentCheckResult> {
  const requirement = await resolveHouseholdRequirement(organizationId, periodId, householdId);
  const totals = await getHouseholdLedgerTotals(organizationId, periodId, householdId);
  const satisfiedMinutes = totals.verifiedMinutes + totals.purchasedMinutes + totals.creditMinutes + totals.waivedMinutes;
  const excessMinutes = Math.max(0, satisfiedMinutes - requirement.requiredMinutes);
  const overpaymentDetected = excessMinutes > 0 && totals.purchasedMinutes > 0;

  if (overpaymentDetected) {
    await createReviewFlag({
      organizationId,
      requirementPeriodId: periodId,
      householdId,
      flagType: "POTENTIAL_OVERPAYMENT_AFTER_REQUIREMENT_REDUCED",
      description: `This family's requirement is now ${(requirement.requiredMinutes / 60).toString()}h but they have ${(satisfiedMinutes / 60).toString()}h satisfied (including ${(totals.purchasedMinutes / 60).toString()}h purchased) — a possible overpayment of ${(excessMinutes / 60).toString()}h. No refund has been issued automatically.`,
    });
  }

  return { overpaymentDetected, requiredMinutes: requirement.requiredMinutes, satisfiedMinutes, excessMinutes };
}

export async function listReviewFlags(organizationId: string, periodId: string) {
  return prisma.ptaVolunteerReviewFlag.findMany({ where: { organizationId, requirementPeriodId: periodId }, orderBy: { createdAt: "desc" } });
}

export async function resolveReviewFlag(organizationId: string, flagId: string, resolutionNotes: string | null, actor: { userId: string }) {
  const existing = await prisma.ptaVolunteerReviewFlag.findFirst({ where: { id: flagId, organizationId } });
  if (!existing) throw new PtaError("PTA_VALIDATION_ERROR", "Review flag not found in this organization.");
  // These close only when the payment or refund itself is settled, under "Payments to settle".
  if (existing.flagType === "PAYMENT_NEEDS_REVIEW" && (existing.sourceType === "stripeRefundFailed" || existing.sourceType === "paymentUnchecked")) {
    throw new PtaError("PTA_VALIDATION_ERROR", 'This item closes when you settle it under "Payments to settle" on the Volunteer payments page.');
  }

  const flag = await prisma.ptaVolunteerReviewFlag.update({
    where: { id: flagId },
    data: { status: "RESOLVED", resolvedByUserId: actor.userId, resolvedAt: new Date(), resolutionNotes: resolutionNotes?.trim() || null },
  });

  await createAuditEvent({
    organizationId,
    actorUserId: actor.userId,
    action: "pta.volunteer_hours.review_flag_resolved",
    entityType: "pta_volunteer_review_flag",
    entityId: flag.id,
    metadata: { resolutionNotes },
  });

  return flag;
}
