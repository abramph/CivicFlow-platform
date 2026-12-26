import { prisma } from "@/lib/prisma";
import { PtaError } from "../errors";
import { buildBuyoutQuote, getFamilyVolunteerSummary } from "./elections";
import { paymentStates } from "./payment-recovery";
import { getVolunteerRequirementPeriod } from "./periods";

/**
 * Finding a family on the officers' payments page, by name, instead of typing
 * its ID. Only this organization's families, in a period of this
 * organization. Changes nothing and doesn't ask Stripe.
 */

const MAX_RESULTS = 10;

export interface HouseholdSearchViewer {
  /** May record a cash or check buyout, and buyouts are on. */
  canRecordOffline: boolean;
  /** May refund and settle online payments. */
  canSettle: boolean;
}

export async function searchPaymentHouseholds(organizationId: string, periodId: string, query: string, viewer: HouseholdSearchViewer) {
  const text = query.trim();
  if (text.length < 2 || text.length > 100) throw new PtaError("PTA_VALIDATION_ERROR", "Type at least two letters of the family's name.");
  await getVolunteerRequirementPeriod(organizationId, periodId);

  const households = await prisma.ptaHousehold.findMany({
    // Prisma passes the text to LIKE as it is: % and _ must match themselves, not any letters.
    where: { organizationId, displayName: { contains: text.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" } },
    select: { id: true, displayName: true, status: true },
    orderBy: { displayName: "asc" },
    take: MAX_RESULTS + 1,
  });
  const shown = households.slice(0, MAX_RESULTS);
  const ids = shown.map((h) => h.id);
  const where = { organizationId, requirementPeriodId: periodId, householdId: { in: ids } };
  const [purchases, charges] = await Promise.all([
    prisma.ptaVolunteerBuyoutPurchase.findMany({ where, orderBy: { createdAt: "desc" } }),
    prisma.ptaVolunteerAssessmentCharge.findMany({ where: { ...where, status: { not: "VOID" } }, orderBy: { createdAt: "desc" } }),
  ]);
  const pendingIds = [...purchases, ...charges].map((p) => p.pendingPaymentId).filter((id): id is string => Boolean(id));
  // The same state the payments page shows: a payment officers settled by hand is never shown as Stripe's.
  const { display } = await paymentStates(organizationId, [...purchases, ...charges].map((p) => p.id));
  const processing = new Set(
    (await prisma.pendingPayment.findMany({ where: { id: { in: pendingIds }, status: "PROCESSING" }, select: { id: true } })).map((r) => r.id)
  );

  const results = [];
  for (const household of shown) {
    const summary = await getFamilyVolunteerSummary(organizationId, periodId, household.id);
    const quote =
      summary.remainingMinutes > 0
        ? await buildBuyoutQuote(organizationId, periodId, household.id, { electionType: "PARTIAL_BUYOUT", hoursElectedMinutes: summary.remainingMinutes }).catch(() => null)
        : null;
    const own = purchases.filter((p) => p.householdId === household.id);
    const owed = charges.filter((c) => c.householdId === household.id);
    const bankProcessing = [...own, ...owed].some(
      (p) => p.pendingPaymentId && processing.has(p.pendingPaymentId) && (p.status === "PENDING" || p.status === "PARTIAL")
    );
    const unsettled = own.some((p) => p.status === "PENDING" && p.providerSessionId) || owed.some((c) => c.status !== "PAID" && c.providerSessionId);
    const paymentStatus = bankProcessing
      ? "BANK_PROCESSING"
      : unsettled
        ? "PAYMENT_PENDING"
        : summary.remainingMinutes === 0
          ? "REQUIREMENT_MET"
          : owed.some((c) => c.status !== "PAID")
            ? "CHARGE_OUTSTANDING"
            : "NOTHING_PAID_FOR_REMAINING_HOURS";
    results.push({
      id: household.id,
      name: household.displayName,
      active: household.status === "ACTIVE",
      requiredMinutes: summary.requirement.requiredMinutes,
      completedMinutes: summary.totals.verifiedMinutes,
      /** Bought, credited or waived. */
      otherCreditMinutes: summary.totals.purchasedMinutes + summary.totals.creditMinutes + summary.totals.waivedMinutes,
      remainingMinutes: summary.remainingMinutes,
      buyoutCents: quote?.totalCents ?? null,
      fullBuyoutCents: summary.fullBuyoutRateCents,
      paymentStatus,
      history: [
        ...own.map((p) => ({
          kind: "purchase" as const,
          id: p.id,
          status: p.status,
          display: display(p),
          bankProcessing: p.status === "PENDING" && Boolean(p.pendingPaymentId && processing.has(p.pendingPaymentId)),
          method: p.paymentMethod,
          cents: p.totalCents,
          refundedCents: p.refundedAmountCents,
          date: (p.completedAt ?? p.createdAt).toISOString(),
        })),
        ...owed.map((c) => ({
          kind: "charge" as const,
          id: c.id,
          status: c.status,
          display: display(c),
          bankProcessing: c.status !== "PAID" && Boolean(c.pendingPaymentId && processing.has(c.pendingPaymentId)),
          method: c.paymentMethod,
          cents: c.amountCents,
          refundedCents: c.refundedCents,
          date: (c.paidAt ?? c.createdAt).toISOString(),
        })),
      ],
      actions: {
        // Never while a bank payment may still arrive: it could be paid twice.
        recordOffline: viewer.canRecordOffline && household.status === "ACTIVE" && summary.remainingMinutes > 0 && !bankProcessing && !unsettled,
        refund: viewer.canSettle && own.some((p) => p.status === "COMPLETED"),
        settle: viewer.canSettle && unsettled && !bankProcessing,
      },
    });
  }
  return { results, more: households.length > MAX_RESULTS };
}
