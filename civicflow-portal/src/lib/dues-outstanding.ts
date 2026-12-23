import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * THE rule for dues still owed: for every open charge, the amount due less
 * payments and adjustments (waivers, credits), never below zero, so that one
 * overpaid charge doesn't hide what is owed on another. Paid, waived and void
 * charges are not owed.
 */
export type ChargeBalance = { amountDue: unknown; amountPaid: unknown; adjustments: { amount: unknown }[] };

const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);

export const sumOutstandingDuesCents = (openCharges: ChargeBalance[]) =>
  openCharges.reduce(
    (sum, charge) =>
      sum + Math.max(0, cents(charge.amountDue) - cents(charge.amountPaid) - charge.adjustments.reduce((total, row) => total + cents(row.amount), 0)),
    0
  );

export async function outstandingDuesCents(where: Prisma.DuesChargeWhereInput): Promise<number> {
  return sumOutstandingDuesCents(
    await prisma.duesCharge.findMany({
      where: { ...where, status: { in: ["PENDING", "PARTIAL"] } },
      select: { amountDue: true, amountPaid: true, adjustments: { select: { amount: true } } },
    })
  );
}
