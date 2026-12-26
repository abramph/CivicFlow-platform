import type { PtaVolunteerBuyoutPurchase } from "@prisma/client";
import { isPtaVolunteerHoursOrgAllowed, isPtaVolunteerHoursPlatformEnabled } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { unfinishedRefund } from "./corrections";
import { recordVolunteerAssessmentPayment } from "./assessment-payments";
import { paidAmounts, readPaymentPage, stripeForAccount } from "./payment-pages";
import { checkingPayment, checkMoneyReturned, dollars, flagPayment, supersedePendingResolutions } from "./payment-review";
import { recordVolunteerBuyoutPurchase } from "./purchases";

const HOUR = 60 * 60_000;
const BATCH = 200;
/** Bank returns and card disputes can arrive months after the payment. */
const RETURN_DAYS = 120;

/** Every row, a batch at a time. */
async function* inBatches<T extends { id: string }>(read: (after: object) => Promise<T[]>) {
  let last: T | undefined;
  do {
    const rows = await read({ orderBy: { id: "asc" }, take: BATCH, ...(last ? { cursor: { id: last.id }, skip: 1 } : {}) });
    if (rows.length) yield rows;
    last = rows.length === BATCH ? rows[rows.length - 1] : undefined;
  } while (last);
}

/** Asks Stripe about one buyout payment and records the answer. */
export async function checkPurchase(purchase: PtaVolunteerBuyoutPurchase): Promise<"credited" | "closed" | "waiting" | "none"> {
  const account = purchase.stripeConnectedAccountId!;
  const sessionId = purchase.providerSessionId!;
  const stripe = await stripeForAccount(account);
  const page = await checkingPayment(purchase, () => readPaymentPage(stripe, account, sessionId));
  if (page.state === "paid") {
    const { outcome } = await recordVolunteerBuyoutPurchase({
      organizationId: purchase.organizationId,
      purchaseId: purchase.id,
      stripeConnectedAccountId: account,
      ...paidAmounts(page.session),
      fromStripe: true,
    });
    return outcome === "RECORDED" ? "credited" : "none";
  }
  if (page.state !== "closed") return "waiting";
  const { count } = await prisma.ptaVolunteerBuyoutPurchase.updateMany({ where: { id: purchase.id, status: "PENDING" }, data: { status: "FAILED" } });
  if (count > 0) {
    await supersedePendingResolutions(prisma, { organizationId: purchase.organizationId, action: "PAYMENT", targetId: purchase.id, reason: "Stripe closed the payment page unpaid." });
  }
  await markClosed(sessionId);
  return count ? "closed" : "none";
}

const markClosed = (stripeSessionId: string) =>
  prisma.pendingPayment.updateMany({ where: { stripeSessionId, status: { in: ["PENDING", "PROCESSING"] } }, data: { status: "FAILED" } });

/**
 * Compares volunteer payments of the last 30 days with Stripe, in case a
 * message from Stripe never arrived or the server stopped while handling it.
 * Credits what was paid and closes what expired. It never charges or refunds
 * anyone.
 */
export async function checkVolunteerPayments(now = Date.now()) {
  const result = { checked: 0, credited: 0, closed: 0, flagged: 0, failed: 0 };
  // The same two switches that decide whether volunteer hours exist at all.
  if (!isPtaVolunteerHoursPlatformEnabled()) return { ...result, skipped: "volunteer hours are switched off" };
  const allowed = (row: { organizationId: string }) => isPtaVolunteerHoursOrgAllowed(row.organizationId);
  const recent = { gte: new Date(now - 30 * 24 * HOUR), lte: new Date(now - HOUR) };

  for await (const purchases of inBatches((page) =>
    prisma.ptaVolunteerBuyoutPurchase.findMany({
      where: { status: { in: ["PENDING", "FAILED"] }, providerSessionId: { not: null }, stripeConnectedAccountId: { not: null }, createdAt: recent },
      ...page,
    })
  )) {
    // A page known to be closed doesn't need asking about every day.
    const closed = await prisma.pendingPayment.findMany({
      where: { stripeSessionId: { in: purchases.map((p) => p.providerSessionId!) }, status: "FAILED" },
      select: { stripeSessionId: true },
    });
    const known = new Set(closed.map((c) => c.stripeSessionId));
    for (const purchase of purchases.filter(allowed)) {
      if (purchase.status === "FAILED" && known.has(purchase.providerSessionId)) continue;
      result.checked += 1;
      try {
        const answer = await checkPurchase(purchase);
        if (answer === "credited" || answer === "closed") result[answer] += 1;
      } catch {
        result.failed += 1;
      }
    }
  }

  // Every attempt, not only the newest, and also those already marked as
  // settled: the server may have stopped before the charge itself was credited.
  for await (const attempts of inBatches((page) =>
    prisma.pendingPayment.findMany({
      where: {
        paymentPurpose: "pta-volunteer-assessment",
        status: { in: ["PENDING", "PROCESSING", "COMPLETED", "MISMATCHED"] },
        stripeSessionId: { not: null },
        createdAt: recent,
      },
      ...page,
    })
  )) {
    const credited = await prisma.ptaVolunteerAssessmentCharge.findMany({
      where: { providerSessionId: { in: attempts.map((a) => a.stripeSessionId!) }, status: "PAID", paymentMethod: "STRIPE" },
      select: { providerSessionId: true },
    });
    const done = new Set(credited.map((c) => c.providerSessionId));
    for (const attempt of attempts.filter(allowed)) {
      const sessionId = attempt.stripeSessionId!;
      if (attempt.status === "COMPLETED" && done.has(sessionId)) continue;
      result.checked += 1;
      try {
        const account = attempt.stripeConnectedAccountId;
        const stripe = await stripeForAccount(account);
        const charge = await prisma.ptaVolunteerAssessmentCharge.findFirst({ where: { pendingPaymentId: attempt.id, status: { in: ["PENDING", "PARTIAL"] } } });
        const read = () => readPaymentPage(stripe, account, sessionId);
        const page = await (charge ? checkingPayment({ ...charge, providerSessionId: sessionId }, read) : read());
        if (page.state === "paid") {
          const chargeId = page.session.metadata?.assessmentChargeId;
          if (!chargeId) continue;
          const { outcome } = await recordVolunteerAssessmentPayment({
            organizationId: attempt.organizationId,
            chargeId,
            stripeConnectedAccountId: account,
            ...paidAmounts(page.session),
            fromStripe: true,
          });
          await prisma.pendingPayment.updateMany({
            where: { id: attempt.id, status: { in: ["PENDING", "PROCESSING"] } },
            data: { status: "COMPLETED", completedAt: new Date() },
          });
          if (outcome === "RECORDED") result.credited += 1;
        } else if (page.state === "closed") {
          result.closed += (await markClosed(sessionId)).count;
        }
      } catch {
        result.failed += 1;
      }
    }
  }

  // A refund that stopped halfway: counted on the purchase, but the hours were never taken back.
  for await (const purchases of inBatches((page) =>
    prisma.ptaVolunteerBuyoutPurchase.findMany({ where: { refundedAmountCents: { gt: 0 }, updatedAt: recent }, ...page })
  )) {
    for (const purchase of purchases.filter(allowed)) {
      try {
        const missing = await unfinishedRefund(purchase);
        if (!missing) continue;
        await flagPayment({
          organizationId: purchase.organizationId,
          requirementPeriodId: purchase.requirementPeriodId,
          householdId: purchase.householdId,
          description: `A refund of ${dollars(missing.cents)} for purchase ${purchase.id} is unfinished: the hours were never taken back. Check in Stripe whether it was sent, then settle it under "Payments to settle".`,
          sourceType: "buyoutRefundUnfinished",
          sourceId: `${purchase.id}:${purchase.refundedAmountCents}`,
        });
        result.flagged += 1;
      } catch {
        result.failed += 1;
      }
    }
  }

  // Money that went back, or a refund that failed, without Unestra being told.
  const online = { stripeConnectedAccountId: { not: null }, providerPaymentIntentId: { not: null } };
  const sincePaid = { gte: new Date(now - RETURN_DAYS * 24 * HOUR) };
  const look = async (payments: { organizationId: string; stripeConnectedAccountId: string | null; providerPaymentIntentId: string | null }[]) => {
    for (const { organizationId, stripeConnectedAccountId, providerPaymentIntentId } of payments.filter(allowed)) {
      result.checked += 1;
      try {
        const account = stripeConnectedAccountId!;
        await checkMoneyReturned({ organizationId, stripeConnectedAccountId: account, providerPaymentIntentId: providerPaymentIntentId! }, await stripeForAccount(account));
      } catch {
        result.failed += 1;
      }
    }
  };
  for await (const purchases of inBatches((page) =>
    prisma.ptaVolunteerBuyoutPurchase.findMany({ where: { ...online, status: { in: ["COMPLETED", "REFUNDED"] }, completedAt: sincePaid }, ...page })
  )) {
    await look(purchases);
  }
  for await (const charges of inBatches((page) =>
    prisma.ptaVolunteerAssessmentCharge.findMany({ where: { ...online, status: "PAID", paidAt: sincePaid }, ...page })
  )) {
    await look(charges);
  }
  return result;
}
