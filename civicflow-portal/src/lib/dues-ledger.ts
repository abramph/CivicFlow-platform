import type { Prisma, DuesAllocationKind, DuesChargeStatus } from "@prisma/client";
import { excessCents, owedCents, planAllocation, toCents, unappliedCents, keptCents } from "@/lib/dues-money";
import { FinanceError } from "@/lib/finance-errors";
import { formatCurrency } from "@/lib/formatting";
import { prisma } from "@/lib/prisma";

/**
 * THE place where dues money is applied to charges and taken off them.
 *
 * A payment covers charges through DuesPaymentAllocation rows, which are only
 * ever added. DuesCharge.amountPaid is their sum, kept up to date here. What a
 * payment has left is the account's credit. Every change to one person's (or
 * household's) dues runs behind lockDuesAccount(), one after the other, and
 * starts from the figures the last one left.
 */

type Tx = Prisma.TransactionClient;
type Account = { organizationId: string; memberId: string };

const dollars = (cents: number) => cents / 100;

/** Held until the transaction ends. Taken before any row of the account is locked. */
export async function lockDuesAccount(tx: Tx, { organizationId, memberId }: Account): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dues-account:${organizationId}:${memberId}`}, 0))`;
  await tx.$queryRaw`SELECT "id" FROM "DuesCharge" WHERE "organizationId" = ${organizationId} AND "memberId" = ${memberId} ORDER BY "id" FOR UPDATE`;
}

const chargeMoney = { id: true, amountDue: true, amountPaid: true, status: true, dueDate: true, adjustments: { select: { amount: true } } } as const;

async function chargesOf(client: Tx, { organizationId, memberId }: Account) {
  return client.duesCharge.findMany({ where: { organizationId, memberId }, orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }, { id: "asc" }], select: chargeMoney });
}

function statusFor(charge: { amountDue: unknown; status: DuesChargeStatus; adjustments: { amount: unknown }[] }, paidCents: number): DuesChargeStatus {
  if (charge.status === "VOID" || charge.status === "WAIVED") return charge.status;
  if (owedCents({ ...charge, status: "PENDING", amountPaid: paidCents / 100 }) === 0) return "PAID";
  return paidCents > 0 ? "PARTIAL" : "PENDING";
}

/** Adds (or, with a negative amount, takes off) part of a payment on a charge. */
async function move(tx: Tx, account: Account, input: { paymentId: string; chargeId: string; cents: number; kind: DuesAllocationKind; actorUserId?: string | null; correctionId?: string | null }) {
  if (input.cents === 0) return;
  const charge = await tx.duesCharge.findFirst({ where: { id: input.chargeId, ...account }, select: chargeMoney });
  if (!charge) throw new Error("Dues charge not found in organization");
  await tx.duesPaymentAllocation.create({
    data: {
      ...account,
      duesPaymentId: input.paymentId,
      duesChargeId: input.chargeId,
      kind: input.kind,
      amount: dollars(input.cents),
      correctionId: input.correctionId ?? null,
      createdByUserId: input.actorUserId ?? null,
    },
  });
  const paidCents = toCents(charge.amountPaid) + input.cents;
  await tx.duesCharge.update({ where: { id: charge.id }, data: { amountPaid: dollars(paidCents), status: statusFor(charge, paidCents) } });
}

const paymentMoney = {
  id: true, amount: true, returnedAmount: true, voidedAt: true, duesChargeId: true, allocationsRecorded: true, paymentDate: true,
  allocations: { select: { duesChargeId: true, amount: true, createdAt: true } },
} as const;

/** A payment from before allocations were recorded covers its charge with its
 *  whole amount. That is written down before anything is moved. */
async function withAllocations(tx: Tx, account: Account, paymentId: string) {
  const payment = await tx.duesPayment.findFirstOrThrow({ where: { id: paymentId, ...account }, select: paymentMoney });
  if (payment.allocationsRecorded) return payment;
  if (payment.duesChargeId && toCents(payment.amount) !== 0) {
    await tx.duesPaymentAllocation.create({
      data: { ...account, duesPaymentId: payment.id, duesChargeId: payment.duesChargeId, kind: "PAYMENT", amount: payment.amount },
    });
  }
  await tx.duesPayment.update({ where: { id: payment.id }, data: { allocationsRecorded: true } });
  return tx.duesPayment.findFirstOrThrow({ where: { id: paymentId }, select: paymentMoney });
}

export const OVERPAYMENT = "OVERPAYMENT";

/** Refuses a payment that is more than its charge until the officer has been told where the rest goes. */
export async function requireOverpaymentConfirmed(tx: Tx, account: Account, chargeId: string, cents: number): Promise<void> {
  const charges = await chargesOf(tx, account);
  const chosen = charges.find((charge) => charge.id === chargeId);
  if (!chosen) throw new FinanceError("Dues charge not found in organization", 404);
  const owed = owedCents(chosen);
  if (cents <= owed) return;
  const { parts, credit } = planAllocation(charges.map((charge) => ({ id: charge.id, owed: owedCents(charge) })), chargeId, cents);
  const others = parts.filter((part) => part.chargeId !== chargeId);
  const money = (value: number) => formatCurrency(value / 100);
  const sentences = [
    owed === 0
      ? `Nothing is owed on the selected charge, and this payment is ${money(cents)}.`
      : `This payment of ${money(cents)} is ${money(cents - owed)} more than the ${money(owed)} still owed on the selected charge.`,
    ...(others.length > 0
      ? [`${money(others.reduce((sum, part) => sum + part.cents, 0))} will go to ${others.length === 1 ? "another open charge" : `${others.length} other open charges, oldest first`}.`]
      : []),
    ...(credit > 0 ? [`${money(credit)} will stay on the account as credit for later charges.`] : []),
    "Check the amount. If it is right, confirm to record it.",
  ];
  throw new FinanceError(sentences.join(" "), 409, OVERPAYMENT);
}

/** Applies a new payment: the chosen charge first, then the others, oldest first; the rest stays as credit. */
export async function allocatePayment(tx: Tx, account: Account, input: { paymentId: string; cents: number; chargeId: string; actorUserId?: string | null }) {
  const charges = await chargesOf(tx, account);
  const { parts } = planAllocation(charges.map((charge) => ({ id: charge.id, owed: owedCents(charge) })), input.chargeId, input.cents);
  for (const part of parts) await move(tx, account, { ...input, chargeId: part.chargeId, cents: part.cents, kind: "PAYMENT" });
}

/** Takes returned money off the account: first what covers nothing, then the charges, the last covered first. */
export async function takeBack(tx: Tx, account: Account, input: { paymentId: string; cents: number; correctionId: string; actorUserId?: string | null }) {
  const payment = await withAllocations(tx, account, input.paymentId);
  // returnedAmount still has the figure from before this correction.
  let left = input.cents - unappliedCents(payment);
  if (left <= 0) return;
  const charges = new Map((await chargesOf(tx, account)).map((charge) => [charge.id, charge]));
  const covered = new Map<string, { cents: number; last: number }>();
  for (const row of payment.allocations) {
    const entry = covered.get(row.duesChargeId) ?? { cents: 0, last: 0 };
    covered.set(row.duesChargeId, { cents: entry.cents + toCents(row.amount), last: Math.max(entry.last, row.createdAt.getTime()) });
  }
  const excess = (id: string) => { const charge = charges.get(id); return charge ? excessCents(charge) : 0; };
  const due = (id: string) => charges.get(id)?.dueDate.getTime() ?? 0;
  const order = [...covered].sort(([a, x], [b, y]) => Number(excess(b) > 0) - Number(excess(a) > 0) || y.last - x.last || due(b) - due(a));
  for (const [chargeId, { cents }] of order) {
    const part = Math.min(left, cents);
    if (part <= 0) continue;
    await move(tx, account, { ...input, chargeId, cents: -part, kind: "CORRECTION" });
    left -= part;
  }
  if (left > 0) throw new Error("A dues payment's allocations don't add up to its amount");
}

/** Puts money back that a withdrawn correction had taken off, as far as the charges still need it. */
export async function putBack(tx: Tx, account: Account, input: { paymentId: string; correctionId: string }) {
  const taken = await tx.duesPaymentAllocation.findMany({ where: { correctionId: input.correctionId, kind: "CORRECTION" }, orderBy: { createdAt: "asc" } });
  for (const row of taken) {
    const charge = await tx.duesCharge.findFirst({ where: { id: row.duesChargeId, ...account }, select: chargeMoney });
    const cents = charge ? Math.min(owedCents(charge), -toCents(row.amount)) : 0;
    await move(tx, account, { ...input, chargeId: row.duesChargeId, cents, kind: "CORRECTION_WITHDRAWN" });
  }
}

/** Money on the account that covers nothing: unapplied payments and what is on a charge beyond its amount. */
export async function duesCreditCents(account: Account, client: Tx = prisma): Promise<number> {
  return (await duesCreditByMember(account.organizationId, [account.memberId], client)).get(account.memberId) ?? 0;
}

export async function duesCreditByMember(organizationId: string, memberIds?: string[], client: Tx = prisma): Promise<Map<string, number>> {
  const where = { organizationId, ...(memberIds ? { memberId: { in: memberIds } } : {}) };
  const [payments, charges] = await Promise.all([
    client.duesPayment.findMany({ where: { ...where, voidedAt: null }, select: { ...paymentMoney, memberId: true } }),
    client.duesCharge.findMany({ where: { ...where, amountPaid: { gt: 0 } }, select: { ...chargeMoney, memberId: true } }),
  ]);
  const credit = new Map<string, number>();
  const add = (memberId: string, cents: number) => { if (cents > 0) credit.set(memberId, (credit.get(memberId) ?? 0) + cents); };
  for (const payment of payments) add(payment.memberId, unappliedCents(payment));
  for (const charge of charges) add(charge.memberId, excessCents(charge));
  return credit;
}

/**
 * Uses the account's credit for open charges: the one named, or all of them
 * oldest first. An officer's explicit step; nothing uses credit by itself.
 * Returns the cents applied.
 */
export async function applyDuesCredit(tx: Tx, account: Account, input: { chargeId?: string | null; actorUserId: string }): Promise<{ applied: number; parts: { paymentId: string; chargeId: string; cents: number }[] }> {
  await lockDuesAccount(tx, account);
  const wanted = (charges: Awaited<ReturnType<typeof chargesOf>>) => charges.filter((charge) => owedCents(charge) > 0 && (!input.chargeId || charge.id === input.chargeId));
  let needed = wanted(await chargesOf(tx, account)).reduce((sum, charge) => sum + owedCents(charge), 0);
  const parts: { paymentId: string; chargeId: string; cents: number }[] = [];
  if (needed === 0) return { applied: 0, parts };

  const list = () => tx.duesPayment.findMany({ where: { ...account, voidedAt: null }, orderBy: [{ paymentDate: "asc" }, { createdAt: "asc" }], select: paymentMoney });
  const free = (await list()).reduce((sum, payment) => sum + unappliedCents(payment), 0);

  // What sits on overpaid charges is needed only when the free money doesn't do.
  let toRelease = Math.max(0, needed - free);
  for (const charge of await chargesOf(tx, account)) {
    let excess = Math.min(toRelease, excessCents(charge));
    if (excess <= 0) continue;
    const onCharge = await tx.duesPayment.findMany({
      where: { ...account, voidedAt: null, OR: [{ allocations: { some: { duesChargeId: charge.id } } }, { allocationsRecorded: false, duesChargeId: charge.id }] },
      orderBy: [{ paymentDate: "desc" }, { createdAt: "desc" }],
      select: { id: true },
    });
    for (const { id } of onCharge) {
      const payment = await withAllocations(tx, account, id);
      const covers = payment.allocations.filter((row) => row.duesChargeId === charge.id).reduce((sum, row) => sum + toCents(row.amount), 0);
      const part = Math.min(excess, covers);
      if (part <= 0) continue;
      await move(tx, account, { paymentId: id, chargeId: charge.id, cents: -part, kind: "EXCESS_RELEASED", actorUserId: input.actorUserId });
      excess -= part;
      toRelease -= part;
    }
  }

  for (const row of await list()) {
    if (needed === 0) break;
    if (unappliedCents(row) === 0) continue;
    const payment = await withAllocations(tx, account, row.id);
    let left = unappliedCents(payment);
    for (const charge of wanted(await chargesOf(tx, account))) {
      const part = Math.min(left, owedCents(charge));
      if (part <= 0) continue;
      await move(tx, account, { paymentId: row.id, chargeId: charge.id, cents: part, kind: "CREDIT_APPLIED", actorUserId: input.actorUserId });
      parts.push({ paymentId: row.id, chargeId: charge.id, cents: part });
      left -= part;
      needed -= part;
    }
  }
  return { applied: parts.reduce((sum, part) => sum + part.cents, 0), parts };
}

/** Everything one account's page needs: what is owed, the credit, and each payment with where it went. */
export async function duesAccountOverview(account: Account) {
  const [charges, payments, credit] = await Promise.all([
    chargesOf(prisma, account),
    prisma.duesPayment.findMany({
      where: account,
      orderBy: [{ paymentDate: "desc" }, { createdAt: "desc" }],
      include: {
        corrections: { orderBy: { createdAt: "asc" } },
        receipt: true,
        allocations: { include: { duesCharge: { select: { id: true, dueDate: true, periodStart: true, periodEnd: true } } }, orderBy: { createdAt: "asc" } },
        duesCharge: { select: { id: true, dueDate: true, periodStart: true, periodEnd: true } },
        duesAccount: { select: { name: true } },
      },
    }),
    duesCreditCents(account),
  ]);
  return {
    charges,
    payments,
    owedCents: charges.reduce((sum, charge) => sum + owedCents(charge), 0),
    paidCents: payments.reduce((sum, payment) => sum + keptCents(payment), 0),
    creditCents: credit,
  };
}
