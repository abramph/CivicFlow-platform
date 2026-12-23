import { Prisma, type DuesCorrectionKind, type DuesPaymentMethod } from "@prisma/client";
import { createAuditEvent } from "@/lib/audit";
import { calendarDay, storedDay, storedDayOf, todayIn } from "@/lib/calendar-dates";
import { allocatePayment, lockDuesAccount, putBack, requireOverpaymentConfirmed, takeBack, applyDuesCredit } from "@/lib/dues-ledger";
import { keptCents, toCents } from "@/lib/dues-money";
import { wholeCents } from "@/lib/dues-payment-creation";
import { FinanceError } from "@/lib/finance-errors";
import { canVoidFinancialRecord } from "@/lib/financial-edit-policy";
import { formatCurrency } from "@/lib/formatting";
import { createMemberTimelineEvent } from "@/lib/member-timeline";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { duesEntryRefusal, entryLock, normalizeReference } from "@/lib/payments/duplicate-entry";
import { prisma } from "@/lib/prisma";
import type { Role } from "@/lib/rbac";
import { z } from "@/lib/validation";

/**
 * Corrections of dues payments. The payment is never changed or removed: a
 * linked record says how much went back, when, why and who recorded it, and
 * the charges, balances, reports and receipts follow from it.
 */

type Tx = Prisma.TransactionClient;
export interface CorrectionActor { userId: string; userEmail?: string | null; role: Role }

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a date.");
const REFUND_METHODS = ["CASH", "CHECK"] as const;
const REPLACEMENT_METHODS = ["CASH", "CHECK", "CREDIT_CARD", "DEBIT_CARD", "ACH", "ZELLE", "CASH_APP", "VENMO", "PAYPAL", "ZEFFY", "OTHER"] as const;

export const correctDuesPaymentSchema = z.object({
  kind: z.enum(["REVERSAL", "REFUND"]),
  amount: wholeCents,
  reason: z.string().trim().min(3, "Say why, in a few words.").max(1000),
  effectiveDate: day.optional(),
  /** Refunds only: how the money was paid out. */
  method: z.enum(REFUND_METHODS).optional(),
  reference: z.string().trim().max(120).nullable().optional(),
  /** One per opened form: the same request sent twice is recorded once. */
  requestKey: z.string().min(8).max(100),
  /** What the officer saw as already returned, so that a second form can't take the same money again. */
  returnedSoFar: z.number().min(0),
  /** Puts a typing mistake right in the same step. */
  replacement: z
    .object({
      amount: wholeCents,
      paymentDate: day,
      method: z.enum(REPLACEMENT_METHODS),
      reference: z.string().trim().max(120).nullable().optional(),
      notes: z.string().trim().max(4000).nullable().optional(),
      duesChargeId: z.string().min(1).nullable().optional(),
    })
    .nullable()
    .optional(),
  confirmOverpayment: z.boolean().optional(),
});
export type CorrectDuesPaymentInput = z.infer<typeof correctDuesPaymentSchema>;

/** Is this the person's own money, or their household's? */
export async function isOwnDuesAccount(organizationId: string, memberId: string, userId: string): Promise<boolean> {
  const [own, family, household] = await Promise.all([
    prisma.orgMember.findFirst({ where: { id: memberId, organizationId, userId }, select: { id: true } }),
    prisma.ptaHouseholdAdult.findFirst({ where: { organizationId, userId, household: { orgMemberId: memberId } }, select: { id: true } }),
    prisma.orgMember.findFirst({ where: { id: memberId, organizationId, household: { members: { some: { userId } } } }, select: { id: true } }),
  ]);
  return Boolean(own || family || household);
}

/** Why this person may not correct this payment, or null. The route has already checked dues:write. */
export async function correctionRefusal(organizationId: string, memberId: string, actor: Pick<CorrectionActor, "userId" | "role">): Promise<string | null> {
  if (!canVoidFinancialRecord(actor.role)) return "Only an owner, administrator or finance officer can reverse or refund a payment.";
  if (await isOwnDuesAccount(organizationId, memberId, actor.userId)) return "This is your own or your household's payment. Ask another authorized officer to correct it.";
  return null;
}

/** Paid by card through Unestra: such money goes back through Stripe. */
export const isCardDuesPayment = (payment: { providerPaymentIntentId: string | null; stripeConnectedAccountId: string | null; method: DuesPaymentMethod; reference: string | null }) =>
  Boolean(payment.providerPaymentIntentId || payment.stripeConnectedAccountId || (payment.method === "STRIPE" && payment.reference?.startsWith("cs_")));

/** Writes the correction and moves the money. Runs behind the account's lock. */
async function addCorrection(
  tx: Tx,
  payment: { id: string; organizationId: string; memberId: string; returnedAmount: unknown },
  input: {
    kind: DuesCorrectionKind; cents: number; reason: string; effectiveDate: Date; method?: DuesPaymentMethod | null; reference?: string | null;
    actor?: CorrectionActor | null; requestKey?: string | null; providerObjectId?: string | null;
  }
) {
  const account = { organizationId: payment.organizationId, memberId: payment.memberId };
  const correction = await tx.duesPaymentCorrection.create({
    data: {
      ...account,
      duesPaymentId: payment.id,
      kind: input.kind,
      amount: input.cents / 100,
      reason: input.reason,
      effectiveDate: input.effectiveDate,
      method: input.method ?? null,
      reference: input.reference ?? null,
      createdByUserId: input.actor?.userId ?? null,
      createdByEmail: input.actor?.userEmail ?? null,
      requestKey: input.requestKey ?? null,
      providerObjectId: input.providerObjectId ?? null,
    },
  });
  await takeBack(tx, account, { paymentId: payment.id, cents: input.cents, correctionId: correction.id, actorUserId: input.actor?.userId });
  await tx.duesPayment.update({ where: { id: payment.id }, data: { returnedAmount: (toCents(payment.returnedAmount) + input.cents) / 100 } });
  await createAuditEvent({
    organizationId: payment.organizationId,
    actorUserId: input.actor?.userId ?? null,
    actorEmail: input.actor?.userEmail ?? null,
    action: `dues_payment.${input.kind.toLowerCase()}`,
    entityType: "dues_payment",
    entityId: payment.id,
    metadata: {
      correctionId: correction.id, amountCents: input.cents, returnedCentsBefore: toCents(payment.returnedAmount), reason: input.reason,
      ...(input.providerObjectId ? { providerObjectId: input.providerObjectId } : {}),
    },
    tx,
  });
  return correction;
}

const TITLE: Record<DuesCorrectionKind, string> = { REVERSAL: "Dues payment reversed", REFUND: "Dues payment refunded", DISPUTE: "Dues payment taken back by the bank" };

const tellTimeline = (payment: { organizationId: string; memberId: string; id: string }, kind: DuesCorrectionKind, cents: number, reason: string, userId: string | null) =>
  createMemberTimelineEvent({
    organizationId: payment.organizationId, memberId: payment.memberId, eventType: "UPDATED", title: TITLE[kind],
    description: `${formatCurrency(cents / 100)}: ${reason}`, newValue: { duesPaymentId: payment.id, amount: (cents / 100).toFixed(2) }, createdByUserId: userId,
  });

export async function correctDuesPayment(organizationId: string, actor: CorrectionActor, paymentId: string, input: CorrectDuesPaymentInput) {
  const payment = await prisma.duesPayment.findFirst({ where: { id: paymentId, organizationId } });
  if (!payment) throw new FinanceError("Payment not found.", 404);
  const refusal = await correctionRefusal(organizationId, payment.memberId, actor);
  if (refusal) throw new FinanceError(refusal, 403);
  if (payment.voidedAt) throw new FinanceError("This payment is void.", 409);
  if (input.kind === "REFUND" && !input.method) throw new FinanceError("Say whether the refund was paid out in cash or by check.");
  if (input.kind === "REVERSAL" && isCardDuesPayment(payment)) {
    throw new FinanceError("This was a card payment. Refund it in Stripe and Unestra records it by itself. If you gave the money back in cash or by check, record that as a refund.", 409);
  }
  if (input.replacement && input.kind !== "REVERSAL") throw new FinanceError("Only a reversal can be replaced by a corrected payment.");

  const timeZone = await getOrganizationTimeZone(organizationId);
  const today = todayIn(timeZone);
  const effective = input.effectiveDate ?? today;
  if (effective > today || (input.replacement && input.replacement.paymentDate > today)) throw new FinanceError("The date can't be in the future.");
  if (input.kind === "REFUND" && effective < calendarDay(payment.paymentDate, timeZone)) throw new FinanceError("A refund can't be dated before the payment.");

  const account = { organizationId, memberId: payment.memberId };
  const cents = toCents(input.amount);
  const record = () =>
    prisma.$transaction(async (tx) => {
      await entryLock(tx, `dues-entry:${organizationId}:${payment.memberId}`);
      await lockDuesAccount(tx, account);
      const again = await tx.duesPaymentCorrection.findUnique({ where: { requestKey: input.requestKey } });
      if (again) {
        if (again.duesPaymentId !== payment.id) throw new FinanceError("This request was already used for another payment.", 409);
        return { correction: again, repeated: true };
      }
      const current = await tx.duesPayment.findFirstOrThrow({ where: { id: payment.id, organizationId } });
      const kept = keptCents(current);
      if (toCents(input.returnedSoFar) !== toCents(current.returnedAmount)) {
        throw new FinanceError("This payment was reversed or refunded a moment ago. Reload the page to see what is left.", 409);
      }
      if (cents > kept) throw new FinanceError(kept === 0 ? "Nothing is left of this payment to give back." : `Only ${formatCurrency(kept / 100)} is left of this payment.`, 409);
      if (input.replacement && cents !== kept) throw new FinanceError("To replace a payment, reverse all of what is left of it.");

      const correction = await addCorrection(tx, current, {
        kind: input.kind, cents, reason: input.reason, effectiveDate: storedDay(effective), actor, requestKey: input.requestKey,
        method: input.kind === "REFUND" ? input.method : null, reference: normalizeReference(input.reference),
      });
      if (!input.replacement) return { correction, repeated: false };

      const next = input.replacement;
      const reference = normalizeReference(next.reference);
      const chargeId = next.duesChargeId === undefined ? current.duesChargeId : next.duesChargeId;
      const charge = chargeId ? await tx.duesCharge.findFirst({ where: { id: chargeId, ...account }, select: { id: true, duesAccountId: true } }) : null;
      if (chargeId && !charge) throw new FinanceError("Dues charge not found for this member.", 404);
      const nextCents = toCents(next.amount);
      // The corrected entry normally has the reference of the wrong one; only another payment stops it.
      const duplicate = await duesEntryRefusal(
        tx,
        { ...account, duesChargeId: charge?.id ?? null, amount: nextCents / 100, method: next.method, paymentDate: storedDay(next.paymentDate), reference },
        { exceptPaymentId: payment.id }
      );
      if (duplicate) throw new FinanceError(duplicate, 409);
      if (charge && !input.confirmOverpayment) await requireOverpaymentConfirmed(tx, account, charge.id, nextCents);
      const replacement = await tx.duesPayment.create({
        data: {
          ...account, duesChargeId: charge?.id ?? null, duesAccountId: charge?.duesAccountId ?? current.duesAccountId, amount: nextCents / 100,
          paymentDate: storedDay(next.paymentDate), method: next.method, reference, notes: next.notes || null, correctionOfId: current.id, allocationsRecorded: true,
        },
      });
      if (charge) await allocatePayment(tx, account, { paymentId: replacement.id, cents: nextCents, chargeId: charge.id, actorUserId: actor.userId });
      await createAuditEvent({
        organizationId, actorUserId: actor.userId, actorEmail: actor.userEmail, action: "payment", entityType: "dues_payment", entityId: replacement.id,
        metadata: { amount: (nextCents / 100).toFixed(2), method: next.method, paymentDate: next.paymentDate, duesChargeId: charge?.id ?? null, replacesDuesPaymentId: current.id, correctionId: correction.id },
        tx,
      });
      return { correction: await tx.duesPaymentCorrection.update({ where: { id: correction.id }, data: { replacementPaymentId: replacement.id } }), repeated: false };
    });

  const result = await record();
  if (!result.repeated) await tellTimeline(payment, input.kind, cents, input.reason, actor.userId);
  return result;
}

/** Applies the account's credit to its open charges, or to one of them. */
export async function spendDuesCredit(organizationId: string, actor: CorrectionActor, memberId: string, chargeId: string | null) {
  const member = await prisma.orgMember.findFirst({ where: { id: memberId, organizationId }, select: { id: true } });
  if (!member) throw new FinanceError("Member not found.", 404);
  if (chargeId && !(await prisma.duesCharge.findFirst({ where: { id: chargeId, organizationId, memberId }, select: { id: true } }))) {
    throw new FinanceError("Dues charge not found for this member.", 404);
  }
  return prisma.$transaction(async (tx) => {
    const result = await applyDuesCredit(tx, { organizationId, memberId }, { chargeId, actorUserId: actor.userId });
    if (result.applied === 0) throw new FinanceError("There is no credit, or no open charge to use it for.", 409);
    await createAuditEvent({
      organizationId, actorUserId: actor.userId, actorEmail: actor.userEmail, action: "dues_credit.applied", entityType: "member", entityId: memberId,
      metadata: { amountCents: result.applied, parts: result.parts }, tx,
    });
    return result;
  });
}

// ── What Stripe reports about card payments ────────────────────────────────

/** Behind the account's lock, with the payment as it is now. */
async function onPayment<T>(paymentId: string, work: (tx: Tx, payment: Prisma.DuesPaymentGetPayload<object>) => Promise<T>): Promise<T> {
  const { organizationId, memberId } = await prisma.duesPayment.findUniqueOrThrow({ where: { id: paymentId }, select: { organizationId: true, memberId: true } });
  return prisma.$transaction(async (tx) => {
    await lockDuesAccount(tx, { organizationId, memberId });
    return work(tx, await tx.duesPayment.findUniqueOrThrow({ where: { id: paymentId } }));
  });
}

async function withdraw(tx: Tx, payment: Prisma.DuesPaymentGetPayload<object>, providerObjectId: string, reason: string): Promise<boolean> {
  const correction = await tx.duesPaymentCorrection.findUnique({ where: { providerObjectId } });
  if (!correction || correction.withdrawnAt || correction.duesPaymentId !== payment.id) return false;
  const cents = toCents(correction.amount);
  await tx.duesPaymentCorrection.update({ where: { id: correction.id }, data: { withdrawnAt: new Date(), withdrawnReason: reason } });
  await tx.duesPayment.update({ where: { id: payment.id }, data: { returnedAmount: (toCents(payment.returnedAmount) - cents) / 100 } });
  await putBack(tx, { organizationId: payment.organizationId, memberId: payment.memberId }, { paymentId: payment.id, correctionId: correction.id });
  await createAuditEvent({
    organizationId: payment.organizationId, action: "dues_payment.correction_withdrawn", entityType: "dues_payment", entityId: payment.id,
    metadata: { correctionId: correction.id, providerObjectId, amountCents: cents, reason }, tx,
  });
  return true;
}

export type ProviderCorrectionOutcome = "APPLIED" | "DUPLICATE" | "NOT_DECIDED" | "WITHDRAWN" | "NOTHING_LEFT";

/** A refund Stripe made of a card dues payment. Repeatable: each refund counts once, under its own id. */
export async function applyProviderDuesRefund(paymentId: string, refund: { id: string; amountCents: number; status: string; failureReason?: string | null; at: Date }): Promise<ProviderCorrectionOutcome> {
  const outcome = await onPayment(paymentId, async (tx, payment): Promise<{ result: ProviderCorrectionOutcome; cents: number }> => {
    if (refund.status === "failed" || refund.status === "canceled") {
      const done = await withdraw(tx, payment, refund.id, `Stripe reports the refund as ${refund.status}${refund.failureReason ? ` (${refund.failureReason})` : ""}.`);
      return { result: done ? "WITHDRAWN" : "NOT_DECIDED", cents: 0 };
    }
    if (refund.status !== "succeeded") return { result: "NOT_DECIDED", cents: 0 };
    if (await tx.duesPaymentCorrection.findUnique({ where: { providerObjectId: refund.id }, select: { id: true } })) return { result: "DUPLICATE", cents: 0 };
    // A refund can include the processing cost, which was never part of the dues.
    const cents = Math.min(refund.amountCents, keptCents(payment));
    if (cents <= 0) return { result: "NOTHING_LEFT", cents: 0 };
    await addCorrection(tx, payment, {
      kind: "REFUND", cents, reason: "Refunded in Stripe.", method: "STRIPE", reference: refund.id, providerObjectId: refund.id,
      effectiveDate: storedDayOf(refund.at, await getOrganizationTimeZone(payment.organizationId)),
    });
    return { result: "APPLIED", cents };
  });
  if (outcome.result === "APPLIED") await tellTimeline(await prisma.duesPayment.findUniqueOrThrow({ where: { id: paymentId } }), "REFUND", outcome.cents, "Refunded in Stripe.", null);
  return outcome.result;
}

const DISPUTE_CLOSED = new Set(["won", "lost", "warning_closed"]);

/** A dispute counts once it is lost; until then it is only shown. */
export async function applyProviderDuesDispute(paymentId: string, dispute: { id: string; amountCents: number; status: string; at: Date }): Promise<ProviderCorrectionOutcome> {
  return onPayment(paymentId, async (tx, payment) => {
    // "Opened" can arrive after "closed".
    if (DISPUTE_CLOSED.has(payment.providerDisputeStatus ?? "") && !DISPUTE_CLOSED.has(dispute.status)) return "DUPLICATE";
    if (payment.providerDisputeStatus !== dispute.status) await tx.duesPayment.update({ where: { id: payment.id }, data: { providerDisputeStatus: dispute.status } });
    if (dispute.status === "won" || dispute.status === "warning_closed") {
      return (await withdraw(tx, payment, dispute.id, "The dispute was decided for the organization.")) ? "WITHDRAWN" : "NOT_DECIDED";
    }
    if (dispute.status !== "lost") return "NOT_DECIDED";
    if (await tx.duesPaymentCorrection.findUnique({ where: { providerObjectId: dispute.id }, select: { id: true } })) return "DUPLICATE";
    const cents = Math.min(dispute.amountCents, keptCents(payment));
    if (cents <= 0) return "NOTHING_LEFT";
    await addCorrection(tx, payment, {
      kind: "DISPUTE", cents, reason: "The payer's bank took the payment back (dispute lost).", method: "STRIPE", reference: dispute.id, providerObjectId: dispute.id,
      effectiveDate: storedDayOf(dispute.at, await getOrganizationTimeZone(payment.organizationId)),
    });
    return "APPLIED";
  });
}
