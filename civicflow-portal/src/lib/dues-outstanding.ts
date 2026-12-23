import type { Prisma } from "@prisma/client";
import { owedCents, type ChargeMoney } from "@/lib/dues-money";
import { prisma } from "@/lib/prisma";

/**
 * THE rule for dues still owed: for every open charge, the amount due less
 * payments and adjustments (waivers, credits), never below zero, so that one
 * overpaid charge doesn't hide what is owed on another. Paid, waived and void
 * charges are not owed.
 */
export const sumOutstandingDuesCents = (openCharges: ChargeMoney[]) => openCharges.reduce((sum, charge) => sum + owedCents(charge), 0);

export async function outstandingDuesCents(where: Prisma.DuesChargeWhereInput): Promise<number> {
  return sumOutstandingDuesCents(
    await prisma.duesCharge.findMany({
      where: { ...where, status: { in: ["PENDING", "PARTIAL"] } },
      select: { amountDue: true, amountPaid: true, status: true, adjustments: { select: { amount: true } } },
    })
  );
}
