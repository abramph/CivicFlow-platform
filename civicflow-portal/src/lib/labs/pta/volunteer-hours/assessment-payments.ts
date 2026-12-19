import type { Prisma, PtaVolunteerAssessmentCharge } from "@prisma/client";
import { createAuditEvent } from "@/lib/audit";
import { getServerEnv } from "@/lib/env";
import { derivePaymentNature, resolveCoveragePlan } from "@/lib/payments/cost-policy";
import { attachStripeSession, createPendingPayment } from "@/lib/payments/pending-payments";
import { getStripeForMode, resolveConnectedAccountForCharges } from "@/lib/payments/stripe-connect";
import { prisma } from "@/lib/prisma";
import { PtaError } from "../errors";
import { postLedgerEntry } from "./ledger";
import { closePaymentPage, isStarting, paidAmounts, paymentPageExpiry, readPaymentPage, stripeForAccount, tryAgain } from "./payment-pages";
import { checkingPayment, dollars, flagPayment, noteStripeConfirmation, supersedePendingResolutions } from "./payment-review";

const UNPAID = ["PENDING", "PARTIAL"] as const;

type Charge = { id: string; organizationId: string; requirementPeriodId: string; householdId: string; pendingPaymentId: string | null; providerSessionId: string | null; stripeConnectedAccountId: string | null };

/** The newest payment attempt for a charge, whether or not it reached the charge itself. */
async function latestAttempt(charge: Charge) {
  const record = charge.pendingPaymentId ? await prisma.pendingPayment.findUnique({ where: { id: charge.pendingPaymentId } }) : null;
  if (record && !record.stripeSessionId && record.status === "PENDING" && isStarting(record.createdAt)) {
    throw tryAgain("Another checkout for this charge is already being prepared. Please try again in a moment.");
  }
  return { record, sessionId: record?.stripeSessionId ?? charge.providerSessionId };
}

/** Closes the charge's payment page before it is paid another way. If it was already paid, that counts. */
async function closeChargePage(charge: Charge, sessionId: string | null) {
  const account = charge.stripeConnectedAccountId;
  if (!sessionId || !account) return;
  const stripe = await stripeForAccount(account);
  const page = await checkingPayment({ ...charge, providerSessionId: sessionId }, () => closePaymentPage(stripe, account, sessionId));
  if (page.state === "processing") {
    throw tryAgain("An earlier payment is still being processed by the bank. Please wait for it to finish before paying again.");
  }
  if (page.state === "paid") {
    await recordVolunteerAssessmentPayment({
      organizationId: charge.organizationId,
      chargeId: charge.id,
      stripeConnectedAccountId: account,
      ...paidAmounts(page.session),
    });
    throw tryAgain("An earlier payment for this charge went through. Reload the page to see it.");
  }
}

/**
 * Payment collection against a posted PtaVolunteerAssessmentCharge — mirrors
 * purchases.ts's Stripe Connect pattern exactly, classified
 * "pta-volunteer-assessment" (FIXED_OBLIGATION, never a donation). V1
 * assumes one successful payment settles the charge in full; the
 * amountPaidCents/status columns already support partial payment if a PTA
 * ever needs installments, without a schema change.
 */
export async function createVolunteerAssessmentCheckout(
  organizationId: string,
  chargeId: string,
  householdId: string,
  actor: { userId: string },
  options: { coverProcessingCosts?: boolean } = {}
): Promise<{ url: string }> {
  // householdId is ALWAYS the caller's own (resolved server-side from
  // requireVolunteerHoursHouseholdAccess, never a client parameter) — this
  // is the tenant-isolation check that stops one family from paying (or
  // even discovering the existence of) another family's assessment.
  const charge = await prisma.ptaVolunteerAssessmentCharge.findFirst({ where: { id: chargeId, organizationId, householdId } });
  if (!charge) throw new PtaError("PTA_VALIDATION_ERROR", "Assessment charge not found in this organization.");
  if (charge.status === "PAID") throw new PtaError("PTA_VALIDATION_ERROR", "This assessment has already been paid.");

  const outstandingCents = charge.amountCents - charge.amountPaidCents;
  if (outstandingCents <= 0) throw new PtaError("PTA_VALIDATION_ERROR", "Nothing is currently owed on this assessment.");

  const { stripeConnectedAccountId, accountMode } = await resolveConnectedAccountForCharges(organizationId);
  const stripe = await getStripeForMode(accountMode as "test" | "live");
  const env = getServerEnv();
  const baseUrl = env.NEXTAUTH_URL.replace(/\/$/, "");

  const nature = derivePaymentNature({ purpose: "pta-volunteer-assessment" });
  const plan = await resolveCoveragePlan({
    organizationId,
    nature,
    baseCents: outstandingCents,
    payerOptedIn: options.coverProcessingCosts === true,
  });

  const { record, sessionId } = await latestAttempt(charge);
  if (sessionId && charge.stripeConnectedAccountId) {
    const account = charge.stripeConnectedAccountId;
    const earlier = await stripeForAccount(account);
    const page = await checkingPayment({ ...charge, providerSessionId: sessionId }, () => readPaymentPage(earlier, account, sessionId));
    const sameChoice = record?.obligationCents === outstandingCents && record.processingCostCents === plan.coverageCents;
    if (page.state === "open" && page.url && sameChoice) return { url: page.url };
    if (page.state !== "closed") await closeChargePage(charge, sessionId);
  }

  const pending = await createPendingPayment({
    organizationId,
    contributorUserId: actor.userId,
    paymentPurpose: "pta-volunteer-assessment",
    paymentNature: nature,
    obligationCents: outstandingCents,
    processingCostCents: plan.coverageCents,
    coverageMode: plan.coverageMode,
    coverageRequired: plan.required,
    coveragePolicyVersion: plan.policyVersion,
    stripeConnectedAccountId,
  });

  // Of two requests at the same moment, only one gets past this line.
  const claimed = await prisma.ptaVolunteerAssessmentCharge.updateMany({
    where: { id: charge.id, status: { in: [...UNPAID] }, pendingPaymentId: charge.pendingPaymentId },
    data: { pendingPaymentId: pending.id, stripeConnectedAccountId, paymentMethod: "STRIPE" },
  });
  if (claimed.count === 0) throw tryAgain("Another checkout for this charge is already being prepared. Please try again in a moment.");

  let session;
  try {
    session = await stripe.checkout.sessions.create(
      {
        mode: "payment",
        expires_at: paymentPageExpiry(),
        payment_intent_data: { metadata: { organizationId, paymentType: "pta-volunteer-assessment" } },
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: "Volunteer Hour Assessment",
                description: "Remaining-hours assessment — not a donation or tax-deductible contribution.",
              },
              unit_amount: plan.totalCents,
            },
            quantity: 1,
          },
        ],
        success_url: `${baseUrl}/labs/pta/my-pta?volunteerAssessment=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/labs/pta/my-pta?volunteerAssessment=cancelled`,
        metadata: {
          product: "Unestra",
          platformOwner: "APH Technologies, LLC",
          paymentType: "pta-volunteer-assessment",
          organizationId,
          stripeConnectedAccountId,
          assessmentChargeId: charge.id,
          pendingPaymentId: pending.id,
          idempotencyReference: pending.idempotencyReference,
          environment: process.env.NODE_ENV ?? "development",
        },
      },
      { stripeAccount: stripeConnectedAccountId, idempotencyKey: `pta-volunteer-assessment-checkout:${pending.id}` }
    );
    if (!session.url) throw new Error("Stripe did not return a checkout URL");
  } catch (error) {
    // The family never got this page, so don't make them wait to try again.
    await prisma.pendingPayment.update({ where: { id: pending.id }, data: { status: "FAILED" } });
    throw error;
  }

  await attachStripeSession(pending.id, session.id);
  const attached = await prisma.ptaVolunteerAssessmentCharge.updateMany({
    where: { id: charge.id, status: { in: [...UNPAID] }, pendingPaymentId: pending.id },
    data: { providerSessionId: session.id },
  });
  if (attached.count === 0) {
    await closePaymentPage(stripe, stripeConnectedAccountId, session.id).catch(() => null);
    throw tryAgain("This charge was just paid or changed. Reload the page before trying again.");
  }

  return { url: session.url! };
}

export type RecordAssessmentPaymentOutcome = { outcome: "RECORDED" } | { outcome: "ALREADY_RECORDED" } | { outcome: "REJECTED"; reason: string };

/** officerAnswer: settled by officers because Stripe couldn't be asked; the ledger says so. */
async function postStripeAssessmentEntry(charge: PtaVolunteerAssessmentCharge, amountCents: number, tx?: Prisma.TransactionClient, officerAnswer = false) {
  await postLedgerEntry({
    tx,
    organizationId: charge.organizationId,
    requirementPeriodId: charge.requirementPeriodId,
    householdId: charge.householdId,
    entryType: "PAYMENT_ELECTRONIC",
    amountCents,
    approvalStatus: "APPROVED",
    sourceType: "assessmentChargePayment",
    sourceId: charge.id,
    description: officerAnswer ? "Volunteer hour assessment payment (Stripe, manually verified by two officers, not confirmed by Stripe)" : "Volunteer hour assessment payment (Stripe)",
  });
}

export async function recordVolunteerAssessmentPayment(input: {
  organizationId: string;
  chargeId: string;
  amountTotalCents: number;
  /** Processing cost the family chose, or had, to cover; already checked
   *  against the checkout's own record. It doesn't pay down the assessment. */
  coverageCents?: number;
  stripeConnectedAccountId: string;
  providerPaymentIntentId: string | null;
  providerSessionId: string;
  currency?: string | null;
  /** Only while the charge still points at this attempt: an officer's answer must not undo another officer's "not paid". */
  attempt?: { pendingPaymentId: string | null; providerSessionId: string | null };
  /** The answer came from Stripe itself (its message, or the daily check), not from an officer. */
  fromStripe?: boolean;
  /** The amount and account come from an officer's answer, not from Stripe: a mismatch is refused, never reported as money Stripe received. */
  officerAnswer?: boolean;
  /** Saved together with the payment, or not at all. */
  alsoSave?: (tx: Prisma.TransactionClient) => Promise<unknown>;
}): Promise<RecordAssessmentPaymentOutcome> {
  const charge = await prisma.ptaVolunteerAssessmentCharge.findFirst({ where: { id: input.chargeId, organizationId: input.organizationId } });
  if (!charge) return { outcome: "REJECTED", reason: "assessment charge not found in this organization" };

  // Only a repeat of the same Stripe payment is ours to ignore; a charge paid
  // by cheque or through another checkout was paid another way.
  const isThisPayment = (paid: { providerPaymentIntentId: string | null; providerSessionId: string | null; paymentMethod: string | null } | null) =>
    (!paid?.paymentMethod || paid.paymentMethod === "STRIPE") &&
    (input.providerPaymentIntentId ? paid?.providerPaymentIntentId === input.providerPaymentIntentId : paid?.providerSessionId === input.providerSessionId);
  // Stripe has the family's money, so an officer must hear about it.
  const flag = (problem: string) =>
    flagPayment({
      organizationId: charge.organizationId,
      requirementPeriodId: charge.requirementPeriodId,
      householdId: charge.householdId,
      description: `Stripe received ${dollars(input.amountTotalCents)} for charge ${charge.id}, but ${problem}. Check payment ${input.providerPaymentIntentId ?? input.providerSessionId} in Stripe; it may need a refund.`,
      sourceType: "assessmentPaymentSession",
      sourceId: input.providerSessionId,
    });
  const reject = async (reason: string, problem = `it could not be credited (${reason})`): Promise<RecordAssessmentPaymentOutcome> => {
    if (!input.officerAnswer) await flag(problem);
    return { outcome: "REJECTED", reason };
  };
  const paidAnotherWay = () => reject("already paid another way", "the charge was already paid another way");

  // The processing cost the family chose, or had, to cover doesn't pay down
  // the charge. The webhook passes it from the settled checkout record;
  // other callers find it on that record here.
  const record = input.coverageCents === undefined ? await prisma.pendingPayment.findUnique({ where: { stripeSessionId: input.providerSessionId } }) : null;
  const creditedCents =
    input.coverageCents !== undefined
      ? input.amountTotalCents - input.coverageCents
      : record && record.totalCents === input.amountTotalCents
        ? record.obligationCents
        : input.amountTotalCents;

  if (charge.status === "PAID") {
    // The same checkout page, with an officer-entered payment ID that Stripe doesn't confirm.
    if (input.fromStripe && charge.paymentMethod === "STRIPE" && charge.providerSessionId === input.providerSessionId && !isThisPayment(charge)) {
      const entered = await noteStripeConfirmation({
        ...charge,
        entityType: "pta_volunteer_assessment_charge",
        enteredPaymentId: charge.providerPaymentIntentId,
        stripePaymentId: input.providerPaymentIntentId,
      });
      if (entered) return { outcome: "ALREADY_RECORDED" };
    }
    if (!isThisPayment(charge)) return paidAnotherWay();
    // An earlier attempt may have stopped between marking the charge paid and
    // posting it (before both were saved together). Posting again is harmless:
    // entries are unique per charge.
    if (charge.providerSessionId) await postStripeAssessmentEntry(charge, creditedCents);
    if (input.fromStripe) await noteStripeConfirmation({
      ...charge,
      entityType: "pta_volunteer_assessment_charge",
      enteredPaymentId: charge.providerPaymentIntentId,
      stripePaymentId: input.providerPaymentIntentId,
    });
    return { outcome: "ALREADY_RECORDED" };
  }

  if ((input.currency ?? "usd") !== "usd") return reject(`paid in ${input.currency}`);

  const outstandingCents = charge.amountCents - charge.amountPaidCents;
  if (outstandingCents !== creditedCents) return reject(`paid ${creditedCents} != outstanding ${outstandingCents}`);
  if (charge.stripeConnectedAccountId !== input.stripeConnectedAccountId) return reject("connected account mismatch");

  const recorded = await prisma.$transaction(async (tx) => {
    const updated = await tx.ptaVolunteerAssessmentCharge.updateMany({
      where: {
        id: charge.id,
        status: { in: [...UNPAID] },
        amountPaidCents: charge.amountPaidCents,
        ...(input.attempt ? { pendingPaymentId: input.attempt.pendingPaymentId, providerSessionId: input.attempt.providerSessionId } : {}),
      },
      data: {
        status: "PAID",
        amountPaidCents: charge.amountCents,
        paidAt: new Date(),
        paymentMethod: "STRIPE",
        providerPaymentIntentId: input.providerPaymentIntentId,
        providerSessionId: input.providerSessionId,
      },
    });
    if (updated.count === 0) return false;
    await postStripeAssessmentEntry(charge, creditedCents, tx, input.officerAnswer);
    await createAuditEvent({
      organizationId: charge.organizationId,
      action: "pta.volunteer_hours.assessment_paid",
      entityType: "pta_volunteer_assessment_charge",
      entityId: charge.id,
      metadata: { amountCents: creditedCents },
      tx,
    });
    await input.alsoSave?.(tx);
    await supersedePendingResolutions(tx, { organizationId: charge.organizationId, action: "PAYMENT", targetId: charge.id, reason: "The payment was recorded another way first." });
    return true;
  });
  if (recorded) return { outcome: "RECORDED" };

  const current = await prisma.ptaVolunteerAssessmentCharge.findUnique({ where: { id: charge.id } });
  // The attempt was settled another way meanwhile; Stripe's money isn't involved.
  if (input.attempt && current?.status !== "PAID") return { outcome: "ALREADY_RECORDED" };
  if (current?.status !== "PAID") return reject("lost settle race");
  if (!isThisPayment(current)) return paidAnotherWay();
  // Recorded a moment ago, perhaps by an officer while Stripe's message waited.
  if (input.fromStripe) {
    await noteStripeConfirmation({ ...current, entityType: "pta_volunteer_assessment_charge", enteredPaymentId: current.providerPaymentIntentId, stripePaymentId: input.providerPaymentIntentId });
  }
  return { outcome: "ALREADY_RECORDED" };
}

export async function recordOfflineVolunteerAssessmentPayment(
  organizationId: string,
  chargeId: string,
  input: { paymentMethod: "CASH" | "CHECK" | "ZELLE" | "CASH_APP" | "OTHER"; reference?: string | null; notes?: string | null },
  actor: { userId: string; userEmail?: string | null }
) {
  const charge = await prisma.ptaVolunteerAssessmentCharge.findFirst({ where: { id: chargeId, organizationId } });
  if (!charge) throw new PtaError("PTA_VALIDATION_ERROR", "Assessment charge not found in this organization.");
  if (charge.status === "PAID") throw new PtaError("PTA_VALIDATION_ERROR", "This assessment has already been paid.");

  const { sessionId } = await latestAttempt(charge);
  await closeChargePage(charge, sessionId);

  return prisma.$transaction(async (tx) => {
    const { count } = await tx.ptaVolunteerAssessmentCharge.updateMany({
      where: { id: charge.id, status: { in: [...UNPAID] }, pendingPaymentId: charge.pendingPaymentId, amountPaidCents: charge.amountPaidCents },
      data: {
        status: "PAID",
        amountPaidCents: charge.amountCents,
        paidAt: new Date(),
        paymentMethod: input.paymentMethod,
        offlineReference: input.reference?.trim() || null,
        offlineNotes: input.notes?.trim() || null,
        recordedByUserId: actor.userId,
      },
    });
    if (count === 0) throw tryAgain("This charge was just paid or changed. Reload the page before trying again.");
    await postLedgerEntry({
      organizationId,
      requirementPeriodId: charge.requirementPeriodId,
      householdId: charge.householdId,
      entryType: "PAYMENT_OFFLINE",
      amountCents: charge.amountCents - charge.amountPaidCents,
      approvalStatus: "APPROVED",
      sourceType: "assessmentChargePayment",
      sourceId: charge.id,
      description: `Offline payment (${input.paymentMethod}) recorded by administrator`,
      tx,
    });
    await createAuditEvent({
      organizationId,
      actorUserId: actor.userId,
      actorEmail: actor.userEmail ?? null,
      action: "pta.volunteer_hours.assessment_offline_payment_recorded",
      entityType: "pta_volunteer_assessment_charge",
      entityId: charge.id,
      metadata: { paymentMethod: input.paymentMethod, amountCents: charge.amountCents },
      tx,
    });
    await supersedePendingResolutions(tx, { organizationId, action: "PAYMENT", targetId: charge.id, reason: "The charge was paid offline." });
    return tx.ptaVolunteerAssessmentCharge.findUniqueOrThrow({ where: { id: charge.id } });
  });
}
