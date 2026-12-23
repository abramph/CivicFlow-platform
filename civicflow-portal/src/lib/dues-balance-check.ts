import { owedCents, toCents, keptCents, excessCents } from "@/lib/dues-money";
import { formatCurrency } from "@/lib/formatting";
import { prisma } from "@/lib/prisma";

/**
 * Works out every member's and household's dues balance again from the
 * recorded charges, payments, corrections, adjustments and applications, and
 * lists where the stored figures say something else. It only reads: a
 * difference is for a finance officer to look into, never repaired here.
 */

export type BalanceDifference = { what: string; stored: string; computed: string; href: string };
export type BalanceCheckRow = {
  memberId: string;
  name: string;
  chargedCents: number;
  adjustedCents: number;
  receivedCents: number;
  returnedCents: number;
  owedCents: number;
  creditCents: number;
  differences: BalanceDifference[];
};
export type BalanceCheck = { checkedAt: Date; accounts: number; rows: BalanceCheckRow[]; withDifferences: BalanceCheckRow[] };

const money = (cents: number) => formatCurrency(cents / 100);

export async function checkDuesBalances(organizationId: string): Promise<BalanceCheck> {
  // One moment for all of it: a payment saved in between can't look like a difference.
  const [members, charges, payments] = await prisma.$transaction(
    [
      prisma.orgMember.findMany({
        where: { organizationId, OR: [{ duesCharges: { some: {} } }, { duesPayments: { some: {} } }] },
        select: { id: true, firstName: true, lastName: true, ptaHouseholdBilling: { select: { displayName: true } } },
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      }),
      prisma.duesCharge.findMany({
        where: { organizationId },
        select: { id: true, memberId: true, amountDue: true, amountPaid: true, status: true, adjustments: { select: { amount: true } } },
      }),
      prisma.duesPayment.findMany({
        where: { organizationId },
        select: {
          id: true, memberId: true, amount: true, returnedAmount: true, voidedAt: true, duesChargeId: true, allocationsRecorded: true,
          allocations: { select: { duesChargeId: true, amount: true } },
          corrections: { where: { withdrawnAt: null }, select: { amount: true } },
        },
      }),
    ],
    { isolationLevel: "RepeatableRead" }
  );

  const rows = members.map((member): BalanceCheckRow => {
    const differences: BalanceDifference[] = [];
    const mine = charges.filter((charge) => charge.memberId === member.id);
    const own = payments.filter((payment) => payment.memberId === member.id);
    const onCharge = new Map<string, number>();
    let credit = 0;
    let returned = 0;

    for (const payment of own) {
      const href = `/dues/payments/${payment.id}`;
      const corrected = payment.corrections.reduce((sum, row) => sum + toCents(row.amount), 0);
      if (corrected !== toCents(payment.returnedAmount)) {
        differences.push({ what: "Reversed or refunded amount of a payment", stored: money(toCents(payment.returnedAmount)), computed: money(corrected), href });
      }
      const kept = keptCents({ ...payment, returnedAmount: corrected / 100 });
      returned += payment.voidedAt ? 0 : corrected;
      const parts = payment.allocationsRecorded
        ? payment.allocations.map((row) => ({ chargeId: row.duesChargeId, cents: toCents(row.amount) }))
        : payment.duesChargeId
          ? [{ chargeId: payment.duesChargeId, cents: kept }]
          : [];
      for (const part of parts) onCharge.set(part.chargeId, (onCharge.get(part.chargeId) ?? 0) + part.cents);
      const applied = parts.reduce((sum, part) => sum + part.cents, 0);
      if (applied > kept) differences.push({ what: "A payment covers more than it is worth", stored: money(applied), computed: money(kept), href });
      credit += Math.max(0, kept - applied);
    }

    let owed = 0;
    for (const charge of mine) {
      const href = `/dues/charges/${charge.id}`;
      const paid = onCharge.get(charge.id) ?? 0;
      onCharge.delete(charge.id);
      if (paid !== toCents(charge.amountPaid)) differences.push({ what: "Amount paid on a charge", stored: money(toCents(charge.amountPaid)), computed: money(paid), href });
      const closed = charge.status === "VOID" || charge.status === "WAIVED";
      const real = { ...charge, amountPaid: paid / 100, status: closed ? charge.status : "PENDING" };
      const left = owedCents(real);
      const status = closed ? charge.status : left === 0 ? "PAID" : paid > 0 ? "PARTIAL" : "PENDING";
      if (status !== charge.status) differences.push({ what: "Status of a charge", stored: charge.status, computed: status, href });
      owed += left;
      credit += excessCents(real);
    }
    for (const [chargeId, cents] of onCharge) {
      if (cents !== 0) differences.push({ what: "Money on a charge of another account", stored: money(cents), computed: money(0), href: `/dues/charges/${chargeId}` });
    }

    return {
      memberId: member.id,
      name: member.ptaHouseholdBilling?.displayName ?? `${member.firstName} ${member.lastName}`.trim(),
      chargedCents: mine.reduce((sum, charge) => sum + (charge.status === "VOID" ? 0 : toCents(charge.amountDue)), 0),
      adjustedCents: mine.reduce((sum, charge) => sum + charge.adjustments.reduce((total, row) => total + toCents(row.amount), 0), 0),
      receivedCents: own.reduce((sum, payment) => sum + (payment.voidedAt ? 0 : toCents(payment.amount)), 0),
      returnedCents: returned,
      owedCents: owed,
      creditCents: credit,
      differences,
    };
  });
  return { checkedAt: new Date(), accounts: rows.length, rows, withDifferences: rows.filter((row) => row.differences.length > 0) };
}
