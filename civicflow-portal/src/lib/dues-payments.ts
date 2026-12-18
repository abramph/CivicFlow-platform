import { Prisma, type DuesChargeStatus, type DuesPaymentMethod, type ProviderAccountContext } from "@prisma/client";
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
  /** Pass the already-validated charge to have its balance updated. Only its
   *  id is used: the figures are read again under a lock (see lockDuesCharge). */
  charge?: { id: string; amountPaid?: unknown; amountDue?: unknown } | null;
}

/**
 * Locks a dues charge for the rest of the transaction and returns its current
 * figures. Two payments or adjustments for the same charge then run one after
 * the other, each starting from the balance the other left, instead of both
 * starting from the same old balance and one of them being lost. Returns null
 * when the charge is not in this organization.
 */
export async function lockDuesCharge(tx: TxClient, organizationId: string, chargeId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "DuesCharge" WHERE "id" = ${chargeId} AND "organizationId" = ${organizationId} FOR UPDATE`;
  if (rows.length === 0) return null;
  return tx.duesCharge.findFirst({ where: { id: chargeId, organizationId } });
}

/** Status for a charge after money has been applied to it. The same rule as
 *  before; only the figures it starts from changed. */
export function chargeStatusAfterPayment(amountPaid: Prisma.Decimal, amountDue: Prisma.Decimal): DuesChargeStatus {
  if (amountPaid.lte(0)) return "PENDING";
  return amountPaid.gte(amountDue) ? "PAID" : "PARTIAL";
}

/**
 * Adds a payment to a charge's paid amount. Must run inside the transaction
 * that records the payment, so that both are saved or neither is.
 */
export async function applyPaymentToCharge(tx: TxClient, organizationId: string, chargeId: string, amount: number | Prisma.Decimal) {
  const charge = await lockDuesCharge(tx, organizationId, chargeId);
  if (!charge) throw new Error("Dues charge not found in organization");
  const amountPaid = new Prisma.Decimal(charge.amountPaid).plus(new Prisma.Decimal(amount));
  return tx.duesCharge.update({
    where: { id: charge.id },
    // A plain number with at most two decimals, exact for the column.
    data: { amountPaid: amountPaid.toNumber(), status: chargeStatusAfterPayment(amountPaid, new Prisma.Decimal(charge.amountDue)) },
  });
}

async function recordDuesPaymentWithClient(tx: TxClient, params: RecordDuesPaymentParams) {
  // Lock the charge before anything refers to it. Saving the payment first
  // would take a weaker lock on the charge, and two payments each holding one
  // would wait for each other for ever.
  if (params.charge && !(await lockDuesCharge(tx, params.organizationId, params.charge.id))) {
    throw new Error("Dues charge not found in organization");
  }
  const payment = await tx.duesPayment.create({
    data: {
      organizationId: params.organizationId,
      memberId: params.memberId,
      duesChargeId: params.duesChargeId ?? null,
      duesAccountId: params.duesAccountId ?? null,
      amount: params.amount,
      paymentDate: params.paymentDate,
      method: params.method,
      reference: params.reference ?? null,
      notes: params.notes ?? null,
      stripeConnectedAccountId: params.stripeConnectedAccountId ?? null,
      providerAccountContext: params.providerAccountContext ?? null,
      processingCostCoverageAmount: params.processingCostCoverageAmount ?? null,
      totalChargedAmount: params.totalChargedAmount ?? null,
    },
  });

  if (params.charge) {
    await applyPaymentToCharge(tx, params.organizationId, params.charge.id, params.amount);
  }

  return payment;
}

/**
 * Creates a DuesPayment row and, if it's applied to a specific charge,
 * updates that charge's amountPaid/status in the same transaction.
 * Shared by the staff dues-payments API, the member payment-report
 * approval flow, and the mobile admin equivalents so charge balance math
 * only lives in one place.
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
