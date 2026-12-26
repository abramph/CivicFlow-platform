import type { Prisma, PtaVolunteerAssessmentCharge, PtaVolunteerBuyoutPurchase } from "@prisma/client";
import { createAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { PERMISSIONS, type Role } from "@/lib/rbac";
import { canDoForOrg, hasCurrentPermissionForOrg } from "@/lib/role-permissions";
import { PtaError } from "../errors";
import { recordVolunteerAssessmentPayment } from "./assessment-payments";
import { postRefund, unfinishedRefund } from "./corrections";
import { postLedgerEntry } from "./ledger";
import { closePaymentPage, isAccountLost, paidAmounts, StripeAccountLost, stripeForAccount, tryAgain } from "./payment-pages";
import { dollars, STRIPE_CONFIRMED, supersedePendingResolutions, UNCHECKED } from "./payment-review";
import { recordVolunteerBuyoutPurchase } from "./purchases";
import { formatMomentDate } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";

/**
 * Settling payments and refunds whose outcome isn't known here.
 *
 * Stripe's own answer always wins. An officer's word is accepted only when
 * the Stripe account is no longer connected, so that nobody can answer but
 * the organization, which still sees the payment in its own Stripe dashboard.
 * Even then it changes nothing until a second authorized officer approves it
 * (see decidePaymentResolution).
 * Nothing is ever settled by itself, and every decision is kept with its
 * evidence. If a payment settled as "not paid" turns out to be paid, it is
 * still credited and flagged as soon as Stripe can be asked again.
 */

type Actor = { userId: string; userEmail?: string | null };
export type PaymentKind = "purchase" | "charge";
/** A second officer approving an answer that Stripe can't confirm. */
type Approval = {
  resolutionId: string;
  approver: Actor;
  initiatedByUserId: string;
  householdId: string;
  notes: string | null;
  /** The refund the approving officer was shown. Applied only if it is still the same. */
  expected?: { minutes?: number; cents?: number };
};

/** The item was settled another way, or no longer matches the answer: the waiting answer is closed. */
class NoLongerApplies extends PtaError {}
const settledElsewhere = (message: string) => new NoLongerApplies("PTA_VOLUNTEER_CHECKOUT_IN_PROGRESS", message);
const noLongerMatches = (message: string) => new NoLongerApplies("PTA_VALIDATION_ERROR", message);

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** A page can be paid for an hour after it is made. */
const CARD_WAIT = 2 * HOUR;
/** A bank debit can take several working days to succeed or fail. */
const BANK_WAIT = 14 * DAY;
/** A refund that was just started may still be on its way to Stripe. */
const REFUND_WAIT = 10 * 60_000;

const invalid = (message: string) => new PtaError("PTA_VALIDATION_ERROR", message);

async function assertNotOwnFamily(organizationId: string, householdId: string, actor: Actor) {
  const own = await prisma.ptaHouseholdAdult.findFirst({ where: { organizationId, householdId, userId: actor.userId }, select: { id: true } });
  if (own) throw new PtaError("PTA_SELF_APPROVAL_FORBIDDEN", "You can't settle a payment of your own family. Ask another authorized officer.");
}

/** Says no while a bank payment may still arrive, so that nobody answers for the bank. */
function refuseWhileBankProcessing(record: { status: string } | null, startedAt: Date, timeZone: string) {
  const ready = startedAt.getTime() + BANK_WAIT;
  if (record?.status === "PROCESSING" && Date.now() < ready) {
    throw tryAgain(`A bank payment for this is still processing. It can't be settled by hand until ${formatMomentDate(new Date(ready), timeZone)}; if Stripe answers first, it settles by itself.`);
  }
}

const ESCALATION =
  "No other officer can approve this yet. It needs a second officer with the volunteer payments permission who isn't in this family: add a second treasurer or finance officer, or contact Unestra support. Until then nothing is changed.";

/** Who could approve answers about these families: allowed to settle payments, and not in the family. Leave out the one who answered. */
async function approversFor(organizationId: string, householdIds: string[]) {
  const members = await prisma.organizationMembership.findMany({ where: { organizationId, status: "active" }, select: { userId: true, role: true } });
  const allowed = new Map<string, boolean>();
  for (const role of new Set(members.map((m) => m.role))) allowed.set(role, await canDoForOrg(organizationId, role, PERMISSIONS.PTA_VOLUNTEER_PAYMENTS_REFUND));
  const officers = members.filter((m) => allowed.get(m.role)).map((m) => m.userId);
  const adults = householdIds.length
    ? await prisma.ptaHouseholdAdult.findMany({ where: { organizationId, householdId: { in: householdIds }, userId: { in: officers } }, select: { householdId: true, userId: true } })
    : [];
  return (householdId: string, initiatedByUserId: string) =>
    officers.filter((userId) => userId !== initiatedByUserId && !adults.some((a) => a.householdId === householdId && a.userId === userId)).length;
}

export type ProposedResult = { settledBy: "officer"; result: "AWAITING_APPROVAL"; resolutionId: string; escalation: string | null };

/** Keeps an officer's answer, with its evidence, for a second officer to approve. Changes nothing else. */
async function propose(
  target: { organizationId: string; requirementPeriodId: string; householdId: string; id: string },
  answer: { action: "PAYMENT" | "REFUND"; targetKind: PaymentKind; outcome: string; details: Prisma.InputJsonObject; evidence: string; explanation?: string | null },
  actor: Actor
): Promise<ProposedResult> {
  const explanation = answer.explanation?.trim() ?? "";
  if (explanation.length < 10) throw invalid("Stripe can't confirm this, so a second officer has to approve your answer. Explain why it is right.");
  let resolutionId: string;
  try {
    resolutionId = await prisma.$transaction(async (tx) => {
      const made = await tx.ptaVolunteerPaymentResolution.create({
        data: {
          organizationId: target.organizationId,
          requirementPeriodId: target.requirementPeriodId,
          householdId: target.householdId,
          action: answer.action,
          targetKind: answer.targetKind,
          targetId: target.id,
          outcome: answer.outcome,
          details: answer.details,
          evidence: answer.evidence,
          explanation,
          initiatedByUserId: actor.userId,
        },
      });
      await createAuditEvent({
        organizationId: target.organizationId,
        actorUserId: actor.userId,
        actorEmail: actor.userEmail ?? null,
        action: "pta.volunteer_hours.payment_resolution_requested",
        entityType: "pta_volunteer_payment_resolution",
        entityId: made.id,
        metadata: { action: answer.action, targetKind: answer.targetKind, targetId: target.id, outcome: answer.outcome, details: answer.details, evidence: answer.evidence, explanation },
        tx,
      });
      return made.id;
    });
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "P2002") {
      throw tryAgain("An answer for this is already waiting for a second officer's approval. Reload the page.");
    }
    throw error;
  }
  const approvers = (await approversFor(target.organizationId, [target.householdId]))(target.householdId, actor.userId);
  return { settledBy: "officer", result: "AWAITING_APPROVAL", resolutionId, escalation: approvers === 0 ? ESCALATION : null };
}

/** Marks the answer approved, in the same transaction as what it changes: two approvals can't both count. */
async function approveInside(tx: Prisma.TransactionClient, organizationId: string, approval: Approval, effect: Prisma.InputJsonObject) {
  // Checked again here, with the approver's membership held, so that a role taken away a moment ago counts.
  const { userId } = approval.approver;
  const [membership] = await tx.$queryRaw<{ role: string; status: string }[]>`
    SELECT "role", "status" FROM "OrganizationMembership" WHERE "organizationId" = ${organizationId} AND "userId" = ${userId} FOR SHARE`;
  const allowed = membership?.status === "active" && (await canDoForOrg(organizationId, membership.role as Role, PERMISSIONS.PTA_VOLUNTEER_PAYMENTS_REFUND));
  if (!allowed) throw new PtaError("PTA_SELF_APPROVAL_FORBIDDEN", "Only an officer who can settle volunteer payments can approve or reject this.");
  if (userId === approval.initiatedByUserId) throw new PtaError("PTA_SELF_APPROVAL_FORBIDDEN", "You gave this answer, so a different authorized officer has to approve or reject it.");
  if (await tx.ptaHouseholdAdult.findFirst({ where: { organizationId, householdId: approval.householdId, userId }, select: { id: true } })) {
    throw new PtaError("PTA_SELF_APPROVAL_FORBIDDEN", "You can't settle a payment of your own family. Ask another authorized officer.");
  }
  const { count } = await tx.ptaVolunteerPaymentResolution.updateMany({
    where: { id: approval.resolutionId, organizationId, status: "PENDING" },
    data: { status: "APPROVED", decidedByUserId: userId, decidedAt: new Date(), decisionNotes: approval.notes },
  });
  if (count === 0) throw tryAgain("This answer was already approved, rejected or cancelled. Reload the page.");
  await createAuditEvent({
    organizationId,
    actorUserId: approval.approver.userId,
    actorEmail: approval.approver.userEmail ?? null,
    action: "pta.volunteer_hours.payment_resolution_approved",
    entityType: "pta_volunteer_payment_resolution",
    entityId: approval.resolutionId,
    metadata: { initiatedByUserId: approval.initiatedByUserId, notes: approval.notes, ...effect },
    tx,
  });
}

/** The answer no longer applies: Stripe answered, or the payment was settled another way. */
async function supersede(organizationId: string, approval: Approval, reason: string) {
  const { count } = await prisma.ptaVolunteerPaymentResolution.updateMany({
    where: { id: approval.resolutionId, organizationId, status: "PENDING" },
    data: { status: "SUPERSEDED", decidedByUserId: approval.approver.userId, decidedAt: new Date(), decisionNotes: reason },
  });
  if (count === 0) return;
  await createAuditEvent({
    organizationId,
    actorUserId: approval.approver.userId,
    actorEmail: approval.approver.userEmail ?? null,
    action: "pta.volunteer_hours.payment_resolution_superseded",
    entityType: "pta_volunteer_payment_resolution",
    entityId: approval.resolutionId,
    metadata: { reason },
  });
}

async function resolveFlags(
  db: Prisma.TransactionClient,
  organizationId: string,
  where: Prisma.PtaVolunteerReviewFlagWhereInput,
  notes: string,
  actor: Actor
) {
  const open = await db.ptaVolunteerReviewFlag.findMany({
    where: { organizationId, status: "OPEN", flagType: "PAYMENT_NEEDS_REVIEW", ...where },
    select: { id: true },
  });
  for (const { id } of open) {
    const { count } = await db.ptaVolunteerReviewFlag.updateMany({
      where: { id, status: "OPEN" },
      data: { status: "RESOLVED", resolvedByUserId: actor.userId, resolvedAt: new Date(), resolutionNotes: notes },
    });
    if (count === 0) continue;
    await createAuditEvent({
      organizationId,
      actorUserId: actor.userId,
      actorEmail: actor.userEmail ?? null,
      action: "pta.volunteer_hours.review_flag_resolved",
      entityType: "pta_volunteer_review_flag",
      entityId: id,
      metadata: { resolutionNotes: notes },
      tx: db,
    });
  }
}

async function loadAttempt(organizationId: string, kind: PaymentKind, id: string) {
  const row: PtaVolunteerBuyoutPurchase | PtaVolunteerAssessmentCharge | null =
    kind === "purchase"
      ? await prisma.ptaVolunteerBuyoutPurchase.findFirst({ where: { id, organizationId, status: "PENDING" } })
      : await prisma.ptaVolunteerAssessmentCharge.findFirst({ where: { id, organizationId, status: { in: ["PENDING", "PARTIAL"] } } });
  const record = row?.pendingPaymentId ? await prisma.pendingPayment.findUnique({ where: { id: row.pendingPaymentId } }) : null;
  const sessionId = record?.stripeSessionId ?? row?.providerSessionId ?? null;
  if (!row) {
    // Another officer's answer came first: say so, without saying anything about other organizations.
    const settled =
      kind === "purchase"
        ? (await prisma.ptaVolunteerBuyoutPurchase.findFirst({ where: { id, organizationId, providerSessionId: { not: null } }, select: { status: true } }))?.status
        : await prisma.ptaVolunteerAssessmentCharge.findFirst({ where: { id, organizationId, status: "PAID" }, select: { status: true, paymentMethod: true } }).then((c) =>
            c && c.paymentMethod !== "STRIPE" ? "OFFLINE" : c?.status
          );
    if (settled === "OFFLINE") throw tryAgain("This charge was already paid offline. Reload the page.");
    if (settled && settled !== "PENDING") {
      throw tryAgain(`This payment was already settled as ${settled === "FAILED" ? "not paid" : "paid"}. Reload the page.`);
    }
  }
  if (row && kind === "charge" && !sessionId) {
    // The charge is still owed, but its last online payment was just settled as not paid.
    const last = await prisma.auditEvent.findFirst({
      where: { organizationId, action: "pta.volunteer_hours.payment_settled", resource: "pta_volunteer_assessment_charge", resourceId: id },
      orderBy: { createdAt: "desc" },
      select: { after: true },
    });
    if ((last?.after as { result?: string } | null)?.result === "NOT_PAID") throw tryAgain("This payment was already settled as not paid. Reload the page.");
  }
  if (!row || !row.stripeConnectedAccountId || !sessionId) throw invalid("There is no unsettled online payment here. Reload the page.");
  const totalCents = record?.totalCents ?? ("totalCents" in row ? row.totalCents : row.amountCents - row.amountPaidCents);
  return { row, account: row.stripeConnectedAccountId, record, sessionId, totalCents, startedAt: (record ?? row).createdAt };
}

export interface SettlePaymentInput {
  kind: PaymentKind;
  id: string;
  outcome: "PAID" | "NOT_PAID";
  /** What the officer saw, and where. */
  evidence: string;
  /** From the organization's own Stripe dashboard. Needed for PAID. */
  stripePaymentId?: string | null;
  /** Why the answer is right. Needed when Stripe can't be asked, for the second officer. */
  explanation?: string | null;
}

/** NEEDS_REVIEW: Stripe has the money, but it couldn't be credited; it is on the officers' review list. */
export type SettlePaymentResult = { settledBy: "stripe" | "officer"; result: "PAID" | "NOT_PAID" | "NEEDS_REVIEW"; alreadyRecorded?: true };

export async function settlePayment(organizationId: string, input: SettlePaymentInput, actor: Actor): Promise<SettlePaymentResult | ProposedResult> {
  return settlePaymentAs(organizationId, input, actor);
}

async function settlePaymentAs(organizationId: string, input: SettlePaymentInput, initiator: Actor, approval?: Approval): Promise<SettlePaymentResult | ProposedResult> {
  // Whoever makes the change answers for it: the approving officer, if there is one.
  const actor = approval?.approver ?? initiator;
  const evidence = input.evidence.trim();
  if (evidence.length < 10) throw invalid("Describe what you checked and what it showed.");
  const attempt = await loadAttempt(organizationId, input.kind, input.id).catch(async (error) => {
    if (approval) await supersede(organizationId, approval, "The payment was settled another way first.");
    throw error;
  });
  const { row, account, record, sessionId, totalCents, startedAt } = attempt;
  await assertNotOwnFamily(organizationId, row.householdId, actor);

  const credit = (amounts: { amountTotalCents: number; providerPaymentIntentId: string | null; providerSessionId: string; currency?: string | null }) =>
    input.kind === "purchase"
      ? recordVolunteerBuyoutPurchase({ organizationId, purchaseId: row.id, stripeConnectedAccountId: account, ...amounts })
      : recordVolunteerAssessmentPayment({ organizationId, chargeId: row.id, stripeConnectedAccountId: account, ...amounts });

  const finish = async (settledBy: "stripe" | "officer", result: SettlePaymentResult["result"], tx?: Prisma.TransactionClient): Promise<SettlePaymentResult> => {
    if (result !== "NEEDS_REVIEW") await resolveFlags(tx ?? prisma, organizationId, { sourceType: UNCHECKED, sourceId: sessionId }, `${result === "PAID" ? "Paid" : "Not paid"}. ${evidence}`, actor);
    await createAuditEvent({
      organizationId,
      actorUserId: actor.userId,
      actorEmail: actor.userEmail ?? null,
      action: "pta.volunteer_hours.payment_settled",
      entityType: input.kind === "purchase" ? "pta_volunteer_buyout_purchase" : "pta_volunteer_assessment_charge",
      entityId: row.id,
      metadata: {
        settledBy,
        result,
        officerAnswer: input.outcome,
        evidence,
        stripePaymentId: input.stripePaymentId ?? null,
        totalCents,
        ...(approval && settledBy === "officer" ? { resolutionId: approval.resolutionId, initiatedByUserId: approval.initiatedByUserId, approvedByUserId: approval.approver.userId } : {}),
      },
      tx,
    });
    return { settledBy, result };
  };
  const approve = async (tx: Prisma.TransactionClient, result: "PAID" | "NOT_PAID") => {
    if (approval) await approveInside(tx, organizationId, approval, { targetKind: input.kind, targetId: row.id, result });
  };
  const giveUp = async (settledBy: "stripe" | "officer") =>
    prisma.$transaction(async (tx) => {
      if (input.kind === "purchase") {
        const { count } = await tx.ptaVolunteerBuyoutPurchase.updateMany({ where: { id: row.id, status: "PENDING" }, data: { status: "FAILED" } });
        if (count === 0) throw settledElsewhere("This payment was already settled by another answer. Reload the page.");
      } else {
        // The charge stays owed, but no longer points at this attempt.
        const { count } = await tx.ptaVolunteerAssessmentCharge.updateMany({
          where: { id: row.id, status: { in: ["PENDING", "PARTIAL"] }, pendingPaymentId: row.pendingPaymentId, providerSessionId: row.providerSessionId },
          data: { pendingPaymentId: null, providerSessionId: null },
        });
        if (count === 0) throw settledElsewhere("This payment was already settled by another answer. Reload the page.");
      }
      if (settledBy === "officer") await approve(tx, "NOT_PAID");
      await supersedePendingResolutions(tx, { organizationId, action: "PAYMENT", targetId: row.id, reason: settledBy === "stripe" ? "Stripe answered." : "The payment was settled another way first." });
      return finish(settledBy, "NOT_PAID", tx);
    });

  // Stripe first. Its answer counts, whatever the officer chose.
  try {
    const page = await closePaymentPage(await stripeForAccount(account), account, sessionId);
    if (page.state === "processing") throw tryAgain("Stripe can still see this payment, and the bank is processing it. It settles by itself; please wait.");
    const byStripe = async () => {
      if (page.state === "closed") return giveUp("stripe");
      const { outcome } = await credit(paidAmounts(page.session));
      if (outcome === "REJECTED") return finish("stripe", "NEEDS_REVIEW");
      const done = await finish("stripe", "PAID");
      return outcome === "ALREADY_RECORDED" ? { ...done, alreadyRecorded: true as const } : done;
    };
    const done = await byStripe();
    if (approval) await supersede(organizationId, approval, "Stripe answered.");
    return done;
  } catch (error) {
    if (!(error instanceof StripeAccountLost)) throw error;
  }

  // Only an officer can answer from here on: never while a bank payment may still arrive.
  refuseWhileBankProcessing(record, startedAt, await getOrganizationTimeZone(organizationId));
  if (input.outcome === "NOT_PAID") {
    if (Date.now() < startedAt.getTime() + CARD_WAIT) throw tryAgain("This payment page may still be open. Please wait two hours after the family started.");
    if (!approval) return propose(row, { action: "PAYMENT", targetKind: input.kind, outcome: "NOT_PAID", details: {}, evidence, explanation: input.explanation }, actor);
    return giveUp("officer");
  }

  const paymentId = input.stripePaymentId?.trim() ?? "";
  // One answer for a malformed ID and for one that can't be used here, wherever it is recorded.
  const badId = () => invalid("Enter the payment ID from the organization's Stripe dashboard. It starts with pi_, ch_ or py_, and isn't recorded for another payment.");
  if (!/^(pi|ch|py)_[A-Za-z0-9]{8,}$/.test(paymentId)) throw badId();
  const used =
    // Volunteer payment IDs are unique across all organizations.
    (await prisma.ptaVolunteerBuyoutPurchase.findFirst({ where: { providerPaymentIntentId: paymentId }, select: { id: true } })) ??
    (await prisma.ptaVolunteerAssessmentCharge.findFirst({ where: { providerPaymentIntentId: paymentId }, select: { id: true } })) ??
    (await prisma.contribution.findFirst({ where: { organizationId, providerPaymentIntentId: paymentId }, select: { id: true } }));
  if (used) throw badId();
  if (!approval) return propose(row, { action: "PAYMENT", targetKind: input.kind, outcome: "PAID", details: { stripePaymentId: paymentId }, evidence, explanation: input.explanation }, actor);
  // The officer's answer is kept with the payment it records, so that Stripe's later message always finds it.
  let settled: SettlePaymentResult | undefined;
  const alsoSave = async (tx: Prisma.TransactionClient) => {
    await approve(tx, "PAID");
    settled = await finish("officer", "PAID", tx);
  };
  const amounts = { amountTotalCents: totalCents, providerPaymentIntentId: paymentId, providerSessionId: sessionId, alsoSave };
  let outcome: string;
  let rejected: string | undefined;
  try {
    const done =
      input.kind === "purchase"
        ? await recordVolunteerBuyoutPurchase({ organizationId, purchaseId: row.id, stripeConnectedAccountId: account, ...amounts, onlyPending: true, officerAnswer: true })
        : await recordVolunteerAssessmentPayment({
            organizationId,
            chargeId: row.id,
            stripeConnectedAccountId: account,
            ...amounts,
            attempt: { pendingPaymentId: row.pendingPaymentId, providerSessionId: row.providerSessionId },
            officerAnswer: true,
          });
    outcome = done.outcome;
    if (done.outcome === "REJECTED") rejected = done.reason;
  } catch (error) {
    // Recorded somewhere a moment ago.
    if ((error as { code?: string } | null)?.code === "P2002") throw badId();
    throw error;
  }
  if (rejected && rejected !== "already paid another way") {
    throw noLongerMatches(`This answer doesn't match the payment that was started (${rejected}). Nothing was changed; give a new answer if it is still needed.`);
  }
  if (outcome !== "RECORDED" || !settled) throw settledElsewhere("This payment was already settled by another answer. Reload the page.");
  return settled;
}

export interface SettleRefundInput {
  purchaseId: string;
  /** SENT: the refund exists in Stripe. NOT_SENT: it was never made. FAILED: it was recorded here, then failed in Stripe. */
  outcome: "SENT" | "NOT_SENT" | "FAILED";
  evidence: string;
  /** The refund's ID in Stripe. Needed for SENT. */
  stripeRefundId?: string | null;
  /** Hours to take back, for a refund that was made in Stripe itself. */
  refundMinutes?: number;
  refundAmountCents?: number;
  /** Why the answer is right. Needed when Stripe can't be asked, for the second officer. */
  explanation?: string | null;
}

/** Finishes or cancels a refund that stopped halfway, or records one that was made in Stripe itself. Never sends money. */
export async function settleRefund(organizationId: string, input: SettleRefundInput, actor: Actor) {
  return settleRefundAs(organizationId, input, actor);
}

type RefundResult = { settledBy: "stripe" | "officer"; outcome: SettleRefundInput["outcome"]; minutes: number; cents: number };

async function settleRefundAs(organizationId: string, input: SettleRefundInput, initiator: Actor, approval?: Approval): Promise<RefundResult | ProposedResult> {
  const actor = approval?.approver ?? initiator;
  const evidence = input.evidence.trim();
  if (evidence.length < 10) throw invalid("Describe what you checked and what it showed.");
  const purchase = await prisma.ptaVolunteerBuyoutPurchase.findFirst({
    where: { id: input.purchaseId, organizationId, status: { in: ["COMPLETED", "REFUNDED"] }, paymentMethod: "STRIPE" },
  });
  if (!purchase?.providerPaymentIntentId || !purchase.stripeConnectedAccountId) throw invalid("Online purchase not found in this organization.");
  await assertNotOwnFamily(organizationId, purchase.householdId, actor);
  if (input.outcome === "FAILED") {
    const online = { ...purchase, providerPaymentIntentId: purchase.providerPaymentIntentId, stripeConnectedAccountId: purchase.stripeConnectedAccountId };
    return settleFailedRefund(online, input.stripeRefundId?.trim() ?? "", evidence, actor, { explanation: input.explanation, approval });
  }

  const refundId = input.stripeRefundId?.trim() ?? "";
  if (input.outcome === "SENT" && !/^(re|pyr)_[A-Za-z0-9]{8,}$/.test(refundId)) throw invalid("Enter the refund ID from Stripe. It starts with re_ or pyr_.");
  const unfinished = await unfinishedRefund(purchase);
  const minutes = unfinished?.minutes ?? input.refundMinutes ?? 0;
  const cents = unfinished?.cents ?? input.refundAmountCents ?? 0;
  if (!unfinished && input.outcome === "NOT_SENT") throw (approval ? settledElsewhere("This refund was already settled. Reload the page.") : invalid("This purchase has no unfinished refund."));
  if (approval && (approval.expected?.minutes !== minutes || approval.expected?.cents !== cents)) {
    throw noLongerMatches("This refund changed since the answer was given, so the answer was not applied. Reload the page and give a new answer.");
  }
  if (unfinished && Date.now() - purchase.updatedAt.getTime() < REFUND_WAIT) {
    throw tryAgain("This refund was started a few minutes ago and may still be on its way to Stripe. Please wait 10 minutes, then check again.");
  }
  if (
    !unfinished &&
    (minutes <= 0 || cents <= 0 || minutes > purchase.hoursElectedMinutes - purchase.refundedMinutes || cents > purchase.totalCents - purchase.refundedAmountCents)
  ) {
    throw invalid("Enter the refunded amount and the hours to take back. They can't be more than what is left of this purchase.");
  }

  let refundedAt: Date | undefined;
  let settledBy: "stripe" | "officer" = "stripe";
  try {
    const stripe = await stripeForAccount(purchase.stripeConnectedAccountId);
    const refunds = (
      await stripe.refunds.list({ payment_intent: purchase.providerPaymentIntentId, limit: 100 }, { stripeAccount: purchase.stripeConnectedAccountId })
    ).data.filter((r) => r.status !== "failed" && r.status !== "canceled");
    if (input.outcome === "SENT") {
      const refund = refunds.find((r) => r.id === refundId);
      if (!refund) throw invalid("Stripe has no such refund for this payment, or it failed.");
      if (refund.created) refundedAt = new Date(refund.created * 1000);
      if (refund.amount !== cents) throw invalid(`Stripe shows a different amount for this refund: $${(refund.amount / 100).toFixed(2)}.`);
    } else if (refunds.reduce((sum, r) => sum + r.amount, 0) > purchase.refundedAmountCents - cents) {
      throw invalid("Stripe shows that this refund was sent. Settle it as sent instead.");
    }
  } catch (error) {
    if (!isAccountLost(error)) throw error;
    settledBy = "officer";
  }
  if (settledBy === "officer" && !approval) {
    const details = { stripeRefundId: refundId || null, refundMinutes: minutes, refundAmountCents: cents };
    return propose(purchase, { action: "REFUND", targetKind: "purchase", outcome: input.outcome, details, evidence, explanation: input.explanation }, actor);
  }

  await prisma.$transaction(async (tx) => {
    // Finishing a refund leaves the purchase as it is, so its row alone can't
    // stop two refund IDs at once: hold it, and look at the ledger again.
    await tx.$queryRaw`SELECT id FROM "PtaVolunteerBuyoutPurchase" WHERE id = ${purchase.id} FOR UPDATE`;
    if (unfinished) {
      const still = await unfinishedRefund(purchase, tx);
      if (still?.cents !== unfinished.cents || still?.minutes !== unfinished.minutes) throw settledElsewhere("This refund was just settled. Reload the page.");
    }
    if (input.outcome === "SENT") {
      const posted = await tx.ptaVolunteerLedgerEntry.findFirst({
        where: { organizationId, sourceType: "buyoutPurchaseRefundPayment", sourceId: refundId },
        select: { id: true },
      });
      if (posted) throw (approval ? settledElsewhere : invalid)("That refund is already recorded.");
    }
    const seen = { id: purchase.id, refundedMinutes: purchase.refundedMinutes, refundedAmountCents: purchase.refundedAmountCents };
    const change = input.outcome === "NOT_SENT" ? -1 : unfinished ? 0 : 1;
    const refundedMinutes = purchase.refundedMinutes + change * minutes;
    const { count } = await tx.ptaVolunteerBuyoutPurchase.updateMany({
      where: seen,
      data: {
        refundedMinutes,
        refundedAmountCents: purchase.refundedAmountCents + change * cents,
        status: refundedMinutes >= purchase.hoursElectedMinutes ? "REFUNDED" : "COMPLETED",
      },
    });
    if (count === 0) throw tryAgain("This purchase just changed. Reload the page.");
    if (settledBy === "officer" && approval) await approveInside(tx, organizationId, approval, { targetKind: "purchase", targetId: purchase.id, outcome: input.outcome, minutes, cents });
    await supersedePendingResolutions(tx, { organizationId, action: "REFUND", targetId: purchase.id, reason: "The refund was settled another way first." });
    if (input.outcome === "SENT") await postRefund(purchase, { minutes, cents, sourceId: refundId, reason: evidence, userId: actor.userId, at: refundedAt }, tx);
    await resolveFlags(
      tx,
      organizationId,
      {
        OR: [
          { sourceType: { in: ["buyoutRefund", "buyoutRefundUnfinished"] }, sourceId: { startsWith: `${purchase.id}:` } },
          // Money Stripe shows as refunded is answered only by recording a refund that was sent.
          ...(input.outcome === "SENT" ? [{ sourceType: "stripeRefund", sourceId: { startsWith: `${purchase.providerPaymentIntentId}:` } }] : []),
        ],
      },
      `${input.outcome === "SENT" ? "Refund sent" : "Refund not sent"}. ${evidence}`,
      actor
    );
    await createAuditEvent({
      organizationId,
      actorUserId: actor.userId,
      actorEmail: actor.userEmail ?? null,
      action: "pta.volunteer_hours.refund_settled",
      entityType: "pta_volunteer_buyout_purchase",
      entityId: purchase.id,
      metadata: {
        settledBy,
        outcome: input.outcome,
        evidence,
        stripeRefundId: refundId || null,
        minutes,
        cents,
        ...(approval && settledBy === "officer" ? { resolutionId: approval.resolutionId, initiatedByUserId: approval.initiatedByUserId, approvedByUserId: approval.approver.userId } : {}),
      },
      tx,
    });
  });
  if (settledBy === "stripe" && approval) await supersede(organizationId, approval, "Stripe answered.");
  return { settledBy, outcome: input.outcome, minutes, cents };
}

/**
 * A refund that was recorded here, with its hours taken back, and that failed
 * in Stripe later: the family has neither the money nor the hours. Puts both
 * back on the purchase, with ledger lines that undo the refund's own, so that
 * it can be refunded again. Never sends money.
 */
async function settleFailedRefund(
  purchase: PtaVolunteerBuyoutPurchase & { providerPaymentIntentId: string; stripeConnectedAccountId: string },
  refundId: string,
  evidence: string,
  actor: Actor,
  { explanation, approval }: { explanation?: string | null; approval?: Approval } = {}
): Promise<RefundResult | ProposedResult> {
  const { organizationId } = purchase;
  const lines = await prisma.ptaVolunteerLedgerEntry.findMany({
    where: { organizationId, sourceId: refundId, sourceType: { in: ["buyoutPurchaseRefund", "buyoutPurchaseRefundPayment"] }, reversalOf: { sourceType: "buyoutPurchase", sourceId: purchase.id } },
  });
  const cents = lines.find((l) => l.entryType === "REFUND")?.amountCents ?? 0;
  const minutes = lines.find((l) => l.entryType === "PURCHASE_REFUND")?.minutes ?? 0;
  if (!refundId || cents <= 0) throw (approval ? settledElsewhere("That refund was already settled. Reload the page.") : invalid("That refund isn't recorded for this purchase."));
  if (approval && (approval.expected?.minutes !== minutes || approval.expected?.cents !== cents)) {
    throw noLongerMatches("This refund changed since the answer was given, so the answer was not applied. Reload the page and give a new answer.");
  }

  let settledBy: "stripe" | "officer" = "stripe";
  try {
    const stripe = await stripeForAccount(purchase.stripeConnectedAccountId);
    const refunds = (await stripe.refunds.list({ payment_intent: purchase.providerPaymentIntentId, limit: 100 }, { stripeAccount: purchase.stripeConnectedAccountId })).data;
    const refund = refunds.find((r) => r.id === refundId);
    if (refund?.status !== "failed" && refund?.status !== "canceled") throw invalid("Stripe doesn't show this refund as failed.");
  } catch (error) {
    if (!isAccountLost(error)) throw error;
    // Only Stripe raises this item, so an officer's word is never all there is.
    const told = await prisma.ptaVolunteerReviewFlag.findFirst({
      where: { organizationId, flagType: "PAYMENT_NEEDS_REVIEW", sourceType: "stripeRefundFailed", sourceId: refundId, status: "OPEN" },
      select: { id: true },
    });
    if (!told) throw invalid("Stripe can't be asked about this refund, and it never reported it as failed. Nothing was changed; ask Stripe support.");
    settledBy = "officer";
  }
  if (settledBy === "officer" && !approval) {
    const details = { stripeRefundId: refundId, refundMinutes: minutes, refundAmountCents: cents };
    return propose(purchase, { action: "REFUND", targetKind: "purchase", outcome: "FAILED", details, evidence, explanation }, actor);
  }

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "PtaVolunteerBuyoutPurchase" WHERE id = ${purchase.id} FOR UPDATE`;
    const undone = await tx.ptaVolunteerLedgerEntry.findFirst({ where: { organizationId, sourceType: "buyoutPurchaseRefundFailed", sourceId: refundId }, select: { id: true } });
    if (undone) throw (approval ? settledElsewhere : invalid)("That failed refund is already recorded.");
    const now = await tx.ptaVolunteerBuyoutPurchase.findUniqueOrThrow({ where: { id: purchase.id } });
    if (now.refundedAmountCents < cents || now.refundedMinutes < minutes) throw tryAgain("This purchase just changed. Reload the page.");
    if (settledBy === "officer" && approval) await approveInside(tx, organizationId, approval, { targetKind: "purchase", targetId: purchase.id, outcome: "FAILED", minutes, cents });
    await supersedePendingResolutions(tx, { organizationId, action: "REFUND", targetId: purchase.id, reason: "The refund was settled another way first." });
    await tx.ptaVolunteerBuyoutPurchase.update({
      where: { id: purchase.id },
      data: { refundedAmountCents: now.refundedAmountCents - cents, refundedMinutes: now.refundedMinutes - minutes, status: "COMPLETED" },
    });
    const reversed = lines[0].reversalOfId;
    const entry = {
      organizationId,
      requirementPeriodId: purchase.requirementPeriodId,
      householdId: purchase.householdId,
      approvalStatus: "APPROVED" as const,
      sourceType: "buyoutPurchaseRefundFailed",
      sourceId: refundId,
      reason: evidence,
      createdByUserId: actor.userId,
      reversalOfId: reversed,
      tx,
    };
    await postLedgerEntry({ ...entry, entryType: "PURCHASE_REFUND", minutes: -minutes, amountCents: -cents, description: `Refund ${refundId} failed: ${(minutes / 60).toString()}h given back` });
    await postLedgerEntry({ ...entry, entryType: "REFUND", amountCents: -cents, description: `Refund ${refundId} failed: ${dollars(cents)} not returned` });
    await resolveFlags(tx, organizationId, { sourceType: "stripeRefundFailed", sourceId: refundId }, `Refund failed; recorded. ${evidence}`, actor);
    await createAuditEvent({
      organizationId,
      actorUserId: actor.userId,
      actorEmail: actor.userEmail ?? null,
      action: "pta.volunteer_hours.refund_settled",
      entityType: "pta_volunteer_buyout_purchase",
      entityId: purchase.id,
      metadata: {
        settledBy,
        outcome: "FAILED",
        evidence,
        stripeRefundId: refundId,
        minutes,
        cents,
        ...(approval && settledBy === "officer" ? { resolutionId: approval.resolutionId, initiatedByUserId: approval.initiatedByUserId, approvedByUserId: approval.approver.userId } : {}),
      },
      tx,
    });
  });
  if (settledBy === "stripe" && approval) await supersede(organizationId, approval, "Stripe answered.");
  return { settledBy, outcome: "FAILED" as const, minutes, cents };
}

export type ResolutionDecision = "APPROVE" | "REJECT" | "CANCEL";

/**
 * A second officer approves or rejects an answer Stripe can't confirm, or the
 * officer who gave it cancels it. Only an approval changes the payment or
 * refund, and only once, however many officers approve at the same moment.
 */
export async function decidePaymentResolution(organizationId: string, resolutionId: string, decision: ResolutionDecision, notes: string | null, actor: Actor) {
  const resolution = await prisma.ptaVolunteerPaymentResolution.findFirst({ where: { id: resolutionId, organizationId } });
  if (!resolution) throw invalid("This answer isn't waiting for approval in this organization.");
  if (resolution.status !== "PENDING") throw tryAgain(`This answer was already ${resolution.status.toLowerCase()}. Reload the page.`);
  const mine = resolution.initiatedByUserId === actor.userId;
  if (decision === "CANCEL") {
    if (!mine) throw new PtaError("PTA_SELF_APPROVAL_FORBIDDEN", "Only the officer who gave this answer can cancel it. You can reject it instead.");
  } else {
    // The same person can't be both officers, whatever role they hold.
    if (mine) throw new PtaError("PTA_SELF_APPROVAL_FORBIDDEN", "You gave this answer, so a different authorized officer has to approve or reject it.");
    await assertNotOwnFamily(organizationId, resolution.householdId, actor);
    if (!(await hasCurrentPermissionForOrg(organizationId, actor.userId, PERMISSIONS.PTA_VOLUNTEER_PAYMENTS_REFUND))) {
      throw new PtaError("PTA_SELF_APPROVAL_FORBIDDEN", "Only an officer who can settle volunteer payments can approve or reject this.");
    }
  }

  if (decision === "APPROVE") {
    const details = resolution.details as { stripePaymentId?: string; stripeRefundId?: string | null; refundMinutes?: number; refundAmountCents?: number };
    const approval: Approval = {
      resolutionId,
      approver: actor,
      initiatedByUserId: resolution.initiatedByUserId,
      householdId: resolution.householdId,
      notes: notes?.trim() || null,
      ...(resolution.action === "REFUND" ? { expected: { minutes: details.refundMinutes, cents: details.refundAmountCents } } : {}),
    };
    const initiator = { userId: resolution.initiatedByUserId };
    const common = { evidence: resolution.evidence, explanation: resolution.explanation };
    try {
      return resolution.action === "PAYMENT"
        ? await settlePaymentAs(
            organizationId,
            { ...common, kind: resolution.targetKind as PaymentKind, id: resolution.targetId, outcome: resolution.outcome as "PAID" | "NOT_PAID", stripePaymentId: details.stripePaymentId ?? null },
            initiator,
            approval
          )
        : await settleRefundAs(
            organizationId,
            {
              ...common,
              purchaseId: resolution.targetId,
              outcome: resolution.outcome as SettleRefundInput["outcome"],
              stripeRefundId: details.stripeRefundId ?? null,
              refundMinutes: details.refundMinutes,
              refundAmountCents: details.refundAmountCents,
            },
            initiator,
            approval
          );
    } catch (error) {
      // Settled another way, or no longer the same: the answer can't wait any longer.
      if (error instanceof NoLongerApplies) {
        await supersede(organizationId, approval, error.message);
        throw error;
      }
      // Another officer's approval came first.
      const now = await prisma.ptaVolunteerPaymentResolution.findUnique({ where: { id: resolutionId }, select: { status: true } });
      if (now && now.status !== "PENDING") throw tryAgain(`This answer was already ${now.status.toLowerCase()}. Reload the page.`);
      throw error;
    }
  }

  const status = decision === "REJECT" ? "REJECTED" : "CANCELLED";
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.ptaVolunteerPaymentResolution.updateMany({
      where: { id: resolutionId, organizationId, status: "PENDING" },
      data: { status, decidedByUserId: actor.userId, decidedAt: new Date(), decisionNotes: notes?.trim() || null },
    });
    if (count === 0) throw tryAgain("This answer was already approved, rejected or cancelled. Reload the page.");
    await createAuditEvent({
      organizationId,
      actorUserId: actor.userId,
      actorEmail: actor.userEmail ?? null,
      action: decision === "REJECT" ? "pta.volunteer_hours.payment_resolution_rejected" : "pta.volunteer_hours.payment_resolution_cancelled",
      entityType: "pta_volunteer_payment_resolution",
      entityId: resolutionId,
      metadata: { initiatedByUserId: resolution.initiatedByUserId, notes: notes?.trim() || null },
      tx,
    });
  });
  return { status };
}

type Payment = { id: string; status: string; paymentMethod: string | null };

/**
 * Each payment's state, as the payments page shows it, wherever it is shown:
 * Stripe's confirmation, an offline record, one officer's word and two
 * officers' word are never shown alike. Changes nothing and doesn't ask Stripe.
 */
export async function paymentStates(organizationId: string, ids: string[], awaiting?: Set<string>) {
  // Online payments an officer entered because Stripe couldn't be asked: Stripe never confirmed them.
  const settled = ids.length
    ? await prisma.auditEvent.findMany({
        where: { organizationId, action: { in: ["pta.volunteer_hours.payment_settled", STRIPE_CONFIRMED] }, resourceId: { in: ids } },
        select: { resourceId: true, action: true, after: true },
      })
    : [];
  const confirmedLater = new Set(settled.filter((e) => e.action === STRIPE_CONFIRMED).map((e) => e.resourceId));
  type Settled = { settledBy?: string; result?: string; resolutionId?: string; approvedByUserId?: string; initiatedByUserId?: string };
  const byOfficers = settled
    .map((e) => ({ resourceId: e.resourceId, after: (e.after ?? {}) as Settled }))
    .filter((e) => e.after.settledBy === "officer" && e.after.result === "PAID" && !confirmedLater.has(e.resourceId));
  // Two officers only when a second, different officer's approval is on record; before that, one officer's word was enough.
  const claimed = byOfficers.flatMap((e) => (e.after.resolutionId && e.after.approvedByUserId ? [e.after.resolutionId] : []));
  const approved = new Map(
    claimed.length
      ? (
          await prisma.ptaVolunteerPaymentResolution.findMany({
            where: { organizationId, id: { in: claimed }, status: "APPROVED" },
            select: { id: true, targetId: true, initiatedByUserId: true, decidedByUserId: true },
          })
        ).map((r) => [r.id, r])
      : []
  );
  const twoOfficers = new Set(
    byOfficers
      .filter((e) => {
        const r = approved.get(e.after.resolutionId ?? "");
        return r && r.targetId === e.resourceId && r.decidedByUserId === e.after.approvedByUserId && r.decidedByUserId !== r.initiatedByUserId;
      })
      .map((e) => e.resourceId)
  );
  const unverified = new Set(byOfficers.map((e) => e.resourceId));
  const waiting =
    awaiting ??
    new Set(
      ids.length
        ? (
            await prisma.ptaVolunteerPaymentResolution.findMany({
              where: { organizationId, action: "PAYMENT", status: "PENDING", targetId: { in: ids } },
              select: { targetId: true },
            })
          ).map((r) => `PAYMENT:${r.targetId}`)
        : []
    );
  const confirmation = (p: Pick<Payment, "id" | "paymentMethod">) =>
    p.paymentMethod && p.paymentMethod !== "STRIPE"
      ? ("OFFLINE" as const)
      : unverified.has(p.id)
        ? twoOfficers.has(p.id)
          ? ("MANUALLY_VERIFIED" as const)
          : ("MANUALLY_VERIFIED_ONE_OFFICER" as const)
        : ("STRIPE" as const);
  const display = (p: Payment) =>
    p.status === "REFUNDED"
      ? ("REFUNDED" as const)
      : p.status === "FAILED"
        ? ("FAILED" as const)
        : p.status === "COMPLETED" || p.status === "PAID"
          ? ({ STRIPE: "CONFIRMED_BY_STRIPE", OFFLINE: "RECORDED_OFFLINE", MANUALLY_VERIFIED: "MANUALLY_VERIFIED", MANUALLY_VERIFIED_ONE_OFFICER: "MANUALLY_VERIFIED_ONE_OFFICER" } as const)[confirmation(p)]
          : waiting.has(`PAYMENT:${p.id}`)
            ? ("AWAITING_APPROVAL" as const)
            : ("UNRESOLVED" as const);
  return { confirmation, display };
}

/** Everything an officer needs to see about this period's payments. Changes nothing and doesn't ask Stripe. */
export async function listVolunteerPayments(organizationId: string, requirementPeriodId: string, now = Date.now(), viewerUserId?: string) {
  const where = { organizationId, requirementPeriodId };
  const household = { select: { displayName: true } };
  const LIMIT = 200;
  const read = await prisma.ptaVolunteerBuyoutPurchase.findMany({ where, include: { household }, orderBy: { createdAt: "desc" }, take: LIMIT + 1 });
  const purchases = read.slice(0, LIMIT);
  const allCharges = await prisma.ptaVolunteerAssessmentCharge.findMany({
    where: { ...where, status: { not: "VOID" } },
    include: { household },
    orderBy: { createdAt: "desc" },
    take: LIMIT + 1,
  });
  // Everything that needs an answer, however old: the history's limit doesn't apply.
  const pendingPurchases = await prisma.ptaVolunteerBuyoutPurchase.findMany({ where: { ...where, status: "PENDING", providerSessionId: { not: null } }, include: { household } });
  const charges = await prisma.ptaVolunteerAssessmentCharge.findMany({
    where: { ...where, status: { in: ["PENDING", "PARTIAL"] }, providerSessionId: { not: null } },
    include: { household },
  });
  const ids = [...purchases, ...pendingPurchases, ...charges].map((p) => p.pendingPaymentId).filter((id): id is string => Boolean(id));
  const records = new Map((await prisma.pendingPayment.findMany({ where: { id: { in: ids } } })).map((r) => [r.id, r]));
  const lost = new Set(
    (await prisma.ptaVolunteerReviewFlag.findMany({ where: { ...where, sourceType: UNCHECKED, status: "OPEN" }, select: { sourceId: true } })).map((f) => f.sourceId)
  );

  // Answers waiting for a second officer, however old.
  const resolutions = await prisma.ptaVolunteerPaymentResolution.findMany({ where: { ...where, status: "PENDING" }, include: { household }, orderBy: { createdAt: "asc" } });
  const awaiting = new Map(resolutions.map((r) => [`${r.action}:${r.targetId}`, r]));
  const viewerFamilies = viewerUserId
    ? new Set((await prisma.ptaHouseholdAdult.findMany({ where: { organizationId, userId: viewerUserId }, select: { householdId: true } })).map((a) => a.householdId))
    : new Set<string>();
  const approvers = resolutions.length ? await approversFor(organizationId, [...new Set(resolutions.map((r) => r.householdId))]) : () => 1;
  const noApprover = new Set(resolutions.filter((r) => approvers(r.householdId, r.initiatedByUserId) === 0).map((r) => r.id));

  const toSettle = [
    ...pendingPurchases.map((p) => ({ ...p, kind: "purchase" as const, cents: p.totalCents })),
    ...charges.map((c) => ({ ...c, kind: "charge" as const, cents: c.amountCents - c.amountPaidCents })),
  ].flatMap((p) => {
    const record = p.pendingPaymentId ? records.get(p.pendingPaymentId) : undefined;
    const since = (record ?? p).createdAt;
    const accountLost = lost.has(record?.stripeSessionId ?? p.providerSessionId);
    const bank = record?.status === "PROCESSING";
    // A page that was opened a moment ago is nothing to worry about.
    if (!accountLost && !bank && now - since.getTime() < CARD_WAIT) return [];
    const bankUntil = bank && now < since.getTime() + BANK_WAIT ? new Date(since.getTime() + BANK_WAIT).toISOString() : null;
    return [
      {
        kind: p.kind,
        id: p.id,
        family: p.household.displayName,
        cents: record?.totalCents ?? p.cents,
        since: since.toISOString(),
        state: accountLost ? ("ACCOUNT_LOST" as const) : bank ? ("BANK_PROCESSING" as const) : ("UNCONFIRMED" as const),
        /** While a bank payment may still arrive, nobody can settle it by hand. */
        bankProcessingUntil: bankUntil,
        awaitingApproval: awaiting.has(`PAYMENT:${p.id}`),
      },
    ];
  });

  const unfinishedRefunds = [];
  const unconfirmedRefund = new Map<string, number>();
  // What unfinishedRefund works out, for all refunded purchases at once.
  const refunded = await prisma.ptaVolunteerBuyoutPurchase.findMany({ where: { ...where, refundedAmountCents: { gt: 0 } }, include: { household } });
  const refundLines = refunded.length
    ? await prisma.ptaVolunteerLedgerEntry.findMany({
        where: { organizationId, entryType: { in: ["PURCHASE_REFUND", "REFUND"] }, reversalOf: { sourceType: "buyoutPurchase", sourceId: { in: refunded.map((p) => p.id) } } },
        select: { entryType: true, minutes: true, amountCents: true, reversalOf: { select: { sourceId: true } } },
      })
    : [];
  const posted = new Map<string, { cents: number; minutes: number }>();
  for (const line of refundLines) {
    const key = line.reversalOf?.sourceId ?? "";
    const sum = posted.get(key) ?? { cents: 0, minutes: 0 };
    if (line.entryType === "REFUND") sum.cents += line.amountCents ?? 0;
    else sum.minutes += line.minutes;
    posted.set(key, sum);
  }
  for (const purchase of refunded) {
    const sum = posted.get(purchase.id) ?? { cents: 0, minutes: 0 };
    const missing = { cents: purchase.refundedAmountCents - sum.cents, minutes: purchase.refundedMinutes - sum.minutes };
    if (missing.cents <= 0 && missing.minutes <= 0) continue;
    unconfirmedRefund.set(purchase.id, Math.max(0, missing.cents));
    if (now - purchase.updatedAt.getTime() >= REFUND_WAIT) unfinishedRefunds.push({ purchaseId: purchase.id, family: purchase.household.displayName, ...missing });
  }

  const review = new Set(
    (
      await prisma.ptaVolunteerReviewFlag.findMany({
        where: { ...where, status: "OPEN", flagType: "PAYMENT_NEEDS_REVIEW", sourceType: { in: ["buyoutPurchase", "paymentIdMismatch"] }, sourceId: { in: purchases.map((p) => p.id) } },
        select: { sourceId: true },
      })
    ).map((f) => f.sourceId)
  );
  // A charge's payment problems: a payment that couldn't be credited (one charge per family and period), or money Stripe shows as refunded.
  const chargeFlags = await prisma.ptaVolunteerReviewFlag.findMany({
    where: { ...where, status: "OPEN", flagType: "PAYMENT_NEEDS_REVIEW", sourceType: { in: ["assessmentPaymentSession", "stripeRefund", "paymentIdMismatch"] } },
    select: { sourceType: true, sourceId: true, householdId: true },
  });
  const flaggedFamilies = new Set(chargeFlags.filter((f) => f.sourceType === "assessmentPaymentSession").map((f) => f.householdId));
  const refundedPayments = new Set(chargeFlags.filter((f) => f.sourceType === "stripeRefund").map((f) => f.sourceId?.split(":")[0]));
  const mismatched = new Set(chargeFlags.filter((f) => f.sourceType === "paymentIdMismatch").map((f) => f.sourceId));
  const chargeNeedsReview = (c: { id: string; householdId: string; providerPaymentIntentId: string | null }) =>
    flaggedFamilies.has(c.householdId) || mismatched.has(c.id) || Boolean(c.providerPaymentIntentId && refundedPayments.has(c.providerPaymentIntentId));
  const { confirmation, display } = await paymentStates(organizationId, [...purchases, ...allCharges].map((p) => p.id), new Set(awaiting.keys()));

  // Refunds recorded here that failed in Stripe later.
  const failedFlags = await prisma.ptaVolunteerReviewFlag.findMany({ where: { ...where, sourceType: "stripeRefundFailed", status: "OPEN" }, select: { sourceId: true } });
  const failedLines = await prisma.ptaVolunteerLedgerEntry.findMany({
    where: { organizationId, entryType: "REFUND", sourceType: "buyoutPurchaseRefundPayment", sourceId: { in: failedFlags.map((f) => f.sourceId!).filter(Boolean) } },
    include: { reversalOf: { select: { sourceId: true } }, household },
  });
  const failedRefunds = failedLines.flatMap((l) =>
    l.reversalOf?.sourceId ? [{ purchaseId: l.reversalOf.sourceId, refundId: l.sourceId!, family: l.household.displayName, cents: l.amountCents ?? 0 }] : []
  );

  const job = await prisma.scheduledJob.findUnique({
    where: { key: "volunteer-payment-check" },
    select: { enabled: true, paused: true, lastSuccessAt: true, lastStatus: true },
  });
  return {
    toSettle,
    awaitingApproval: resolutions.map((r) => {
      const details = r.details as { stripePaymentId?: string; stripeRefundId?: string | null; refundAmountCents?: number; refundMinutes?: number };
      const mine = r.initiatedByUserId === viewerUserId;
      return {
        id: r.id,
        action: r.action as "PAYMENT" | "REFUND",
        targetKind: r.targetKind as PaymentKind,
        targetId: r.targetId,
        family: r.household.displayName,
        outcome: r.outcome,
        stripeId: details.stripePaymentId ?? details.stripeRefundId ?? null,
        cents: details.refundAmountCents ?? null,
        evidence: r.evidence,
        explanation: r.explanation,
        since: r.createdAt.toISOString(),
        byViewer: mine,
        /** What the server would allow this viewer; it checks again. */
        viewerMayDecide: Boolean(viewerUserId) && !mine && !viewerFamilies.has(r.householdId),
        escalation: noApprover.has(r.id) ? ESCALATION : null,
      };
    }),
    unfinishedRefunds,
    failedRefunds,
    history: purchases.map((p) => {
      // The refunded total in three parts that never overlap: done, not finished, and failed in Stripe.
      const unconfirmedRefundCents = Math.min(p.refundedAmountCents, unconfirmedRefund.get(p.id) ?? 0);
      const failedRefundCents = Math.min(
        p.refundedAmountCents - unconfirmedRefundCents,
        failedRefunds.filter((r) => r.purchaseId === p.id).reduce((sum, r) => sum + r.cents, 0)
      );
      return {
      id: p.id,
      family: p.household.displayName,
      status: p.status,
      method: p.paymentMethod,
      reference: p.offlineReference,
      minutes: p.hoursElectedMinutes,
      cents: p.totalCents,
      refundedMinutes: p.refundedMinutes,
      refundedCents: p.refundedAmountCents,
      /** Part of refundedCents that is counted but not finished. */
      unconfirmedRefundCents,
      /** Part of refundedCents that Stripe reported as failed; an officer still has to record it. */
      failedRefundCents,
      /** Part of refundedCents that went through. */
      refundDoneCents: p.refundedAmountCents - unconfirmedRefundCents - failedRefundCents,
      confirmation: confirmation(p),
      display: display(p),
      needsReview: review.has(p.id),
      bankProcessing: Boolean(p.pendingPaymentId && records.get(p.pendingPaymentId)?.status === "PROCESSING" && p.status === "PENDING"),
      date: (p.completedAt ?? p.createdAt).toISOString(),
      };
    }),
    charges: allCharges.slice(0, LIMIT).map((c) => ({
      id: c.id,
      family: c.household.displayName,
      status: c.status,
      method: c.paymentMethod,
      reference: c.offlineReference,
      cents: c.amountCents,
      paidCents: c.amountPaidCents,
      refundedCents: c.refundedCents,
      confirmation: c.status === "PAID" ? confirmation(c) : null,
      display: display(c),
      needsReview: chargeNeedsReview(c),
      date: (c.paidAt ?? c.createdAt).toISOString(),
    })),
    truncated: read.length > LIMIT || allCharges.length > LIMIT,
    dailyCheck: { on: Boolean(job?.enabled && !job.paused), lastSuccessAt: job?.lastSuccessAt?.toISOString() ?? null, lastStatus: job?.lastStatus ?? null },
  };
}
