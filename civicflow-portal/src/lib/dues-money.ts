/**
 * What dues money is worth. No database, so pages, forms and tests share it.
 * `amount` of a payment never changes; `returnedAmount` is what went back in
 * reversals, refunds and lost disputes.
 */
export type DuesPaymentMoney = { amount: unknown; returnedAmount?: unknown; voidedAt?: Date | string | null };

export const duesPaymentMoneySelect = { amount: true, returnedAmount: true, voidedAt: true } as const;

export const toCents = (value: unknown) => Math.round(Number(value ?? 0) * 100);

/** What the organization still has of a payment. */
export const keptCents = (payment: DuesPaymentMoney) =>
  payment.voidedAt ? 0 : Math.max(0, toCents(payment.amount) - toCents(payment.returnedAmount));
export const sumKeptDues = (payments: DuesPaymentMoney[]) => payments.reduce((sum, payment) => sum + keptCents(payment), 0) / 100;

export type ChargeMoney = { amountDue: unknown; amountPaid: unknown; status: string; adjustments: { amount: unknown }[] };

const adjustedCents = (charge: ChargeMoney) => charge.adjustments.reduce((sum, row) => sum + toCents(row.amount), 0);

/** Still owed on a charge, never below zero. Paid, waived and void charges are not owed. */
export const owedCents = (charge: ChargeMoney) =>
  ["PAID", "WAIVED", "VOID"].includes(charge.status) ? 0 : Math.max(0, toCents(charge.amountDue) - toCents(charge.amountPaid) - adjustedCents(charge));

/** Money on a charge beyond what it asks for. It belongs to the account's credit. */
export function excessCents(charge: ChargeMoney): number {
  const paid = Math.max(0, toCents(charge.amountPaid));
  if (charge.status === "VOID") return paid;
  // A waiver can be recorded for the whole charge although part of it was paid;
  // it forgives the rest and gives nothing back.
  const asked = charge.status === "WAIVED" ? toCents(charge.amountDue) : Math.max(0, toCents(charge.amountDue) - adjustedCents(charge));
  return Math.max(0, paid - asked);
}

/** A payment's part that covers no charge. */
export function unappliedCents(payment: DuesPaymentMoney & { duesChargeId: string | null; allocationsRecorded: boolean; allocations: { amount: unknown }[] }): number {
  if (!payment.allocationsRecorded && payment.duesChargeId) return 0;
  return Math.max(0, keptCents(payment) - payment.allocations.reduce((sum, row) => sum + toCents(row.amount), 0));
}

export type AllocationPlan = { chargeId: string; cents: number }[];

/** Spreads money over open charges: the chosen one first, then the others, oldest first. */
export function planAllocation(open: { id: string; owed: number }[], chosenId: string | null, cents: number): { parts: AllocationPlan; credit: number } {
  const ordered = [...open.filter((charge) => charge.id === chosenId), ...open.filter((charge) => charge.id !== chosenId)];
  const parts: AllocationPlan = [];
  let left = cents;
  for (const charge of ordered) {
    const part = Math.min(left, charge.owed);
    if (part > 0) parts.push({ chargeId: charge.id, cents: part });
    left -= Math.max(0, part);
  }
  return { parts, credit: left };
}

export type PaymentState = "RECORDED" | "PARTLY_RETURNED" | "RETURNED" | "VOID";
export function paymentState(payment: DuesPaymentMoney): PaymentState {
  if (payment.voidedAt) return "VOID";
  if (toCents(payment.returnedAmount) <= 0) return "RECORDED";
  return keptCents(payment) === 0 ? "RETURNED" : "PARTLY_RETURNED";
}

export const CORRECTION_LABEL = { REVERSAL: "Reversed", REFUND: "Refunded", DISPUTE: "Taken back by the bank" } as const;
