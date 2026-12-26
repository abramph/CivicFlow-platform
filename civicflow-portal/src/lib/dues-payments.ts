import type { DuesPaymentMethod, Prisma, ProviderAccountContext } from "@prisma/client";
import { allocatePayment, lockDuesAccount, requireOverpaymentConfirmed } from "@/lib/dues-ledger";
import { toCents } from "@/lib/dues-money";
import { prisma } from "@/lib/prisma";

type TxClient = Prisma.TransactionClient;

interface RecordDuesPaymentParams {
  organizationId: string;
  memberId: string;
  duesChargeId?: string | null;
  duesAccountId?: string | null;
  amount: number;
  paymentDate: Date;
  method: DuesPaymentMethod;
  reference?: string | null;
  notes?: string | null;
  /** CONNECT-E (§56): immutable account attribution — only the Stripe
   * webhook path passes these; offline/manual entries leave them null. */
  stripeConnectedAccountId?: string | null;
  providerAccountContext?: ProviderAccountContext | null;
  /** FEE-COVER-C: voluntary processing-cost coverage split, dollars.
   * `amount` above must ALWAYS be the base dues figure — it alone settles
   * the DuesCharge obligation below; coverage never inflates it. Only the
   * Stripe webhook path passes these; offline/manual entries leave them
   * null. */
  processingCostCoverageAmount?: number | null;
  totalChargedAmount?: number | null;
  /** Stripe's id of a card payment; its refunds and disputes are found by it. */
  providerPaymentIntentId?: string | null;
  createdByUserId?: string | null;
  /** The already-validated charge this payment is for. Only its id is used:
   *  the figures are read again behind the account's lock. Without one the
   *  money stays on the account as credit. */
  charge?: { id: string; amountPaid?: unknown; amountDue?: unknown } | null;
  /** Whether an amount above the charge has been confirmed. Money that has
   *  already arrived (card, bank) passes true: it can't be refused. */
  overpaymentConfirmed: boolean;
}

async function recordDuesPaymentWithClient(tx: TxClient, params: RecordDuesPaymentParams) {
  const account = { organizationId: params.organizationId, memberId: params.memberId };
  const cents = toCents(params.amount);
  await lockDuesAccount(tx, account);
  if (params.charge) {
    const charge = await tx.duesCharge.findFirst({ where: { id: params.charge.id, ...account }, select: { id: true } });
    if (!charge) throw new Error("Dues charge not found in organization");
    if (!params.overpaymentConfirmed) await requireOverpaymentConfirmed(tx, account, charge.id, cents);
  }
  const payment = await tx.duesPayment.create({
    data: {
      ...account,
      duesChargeId: params.duesChargeId ?? null,
      duesAccountId: params.duesAccountId ?? null,
      amount: params.amount,
      paymentDate: params.paymentDate,
      method: params.method,
      reference: params.reference ?? null,
      notes: params.notes ?? null,
      stripeConnectedAccountId: params.stripeConnectedAccountId ?? null,
      providerAccountContext: params.providerAccountContext ?? null,
      providerPaymentIntentId: params.providerPaymentIntentId ?? null,
      processingCostCoverageAmount: params.processingCostCoverageAmount ?? null,
      totalChargedAmount: params.totalChargedAmount ?? null,
      allocationsRecorded: true,
    },
  });
  if (params.charge) await allocatePayment(tx, account, { paymentId: payment.id, cents, chargeId: params.charge.id, actorUserId: params.createdByUserId });
  return payment;
}

/**
 * Creates a DuesPayment row and, if it's applied to a specific charge, covers
 * that charge and with any rest the person's other open charges, in the same
 * transaction (see dues-ledger.ts). Every way a dues payment arrives goes
 * through here: staff form, household form, import, approved report, card
 * event, mobile.
 *
 * Pass `tx` when composing this inside a larger transaction (e.g. a
 * compare-and-swap claim on a PaymentReport that must roll back together
 * with the payment if the claim loses a race) — otherwise this opens its
 * own transaction, preserving the original standalone behavior.
 */
export async function recordDuesPayment(params: RecordDuesPaymentParams, tx?: TxClient) {
  if (tx) return recordDuesPaymentWithClient(tx, params);
  return prisma.$transaction((innerTx) => recordDuesPaymentWithClient(innerTx, params));
}
