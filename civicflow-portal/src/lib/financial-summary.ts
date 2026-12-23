import { outstandingDuesCents } from "@/lib/dues-outstanding";
import { totalNetGifts } from "@/lib/giving/gift-totals";
import { addDays, inDays, todayIn } from "@/lib/calendar-dates";
import { receivedDuesCents } from "@/lib/income";
import { getOrganizationTimeZone } from "@/lib/organization-time";

/**
 * Shared "safe" financial summary — mirrors the main org dashboard's own
 * technique (src/app/(portal)/dashboard/page.tsx) exactly: every total is
 * computed via a DB-side Decimal SUM() (Postgres aggregate, not a JS
 * reduce over floats), converted to integer CENTS exactly once per
 * aggregate, then combined using only integer arithmetic. This is
 * deliberately NOT the GENERAL_FINANCIAL report type's technique (a plain
 * `.reduce((sum, row) => sum + Number(row.amount), 0)` over fetched rows),
 * which is float-summation-error-prone — see docs/reports for why.
 *
 * Scoped to dues + contributions only (member-payments administration).
 * Expenditures/ledger are deliberately excluded — out of scope for the
 * Mobile Admin Payments program (PR D); see program notes for why.
 */

export interface MemberPaymentsFinancialSummary {
  /** All dues received, less refunds and reversals (see income.ts). */
  totalDuesCollectedCents: number;
  /** All-time Contribution total after refunds (voided contributions excluded). */
  totalContributionsCents: number;
  /** Dues still owed on open charges (see dues-outstanding.ts). */
  duesOutstandingCents: number;
  /** DuesPayment total from the last 30 days on the organization's calendar, like the dashboard. */
  duesCollected30dCents: number;
}

export async function getMemberPaymentsFinancialSummary(organizationId: string): Promise<MemberPaymentsFinancialSummary> {
  const timeZone = await getOrganizationTimeZone(organizationId);
  const since = addDays(todayIn(timeZone), -30);

  const [duesOutstandingCents, duesCollected30d, duesTotal, contributionsTotal] = await Promise.all([
    outstandingDuesCents({ organizationId }),
    receivedDuesCents({ organizationId, ...inDays("paymentDate", since, null, timeZone) }),
    receivedDuesCents({ organizationId }),
    totalNetGifts({ organizationId, voidedAt: null }),
  ]);

  return {
    totalDuesCollectedCents: duesTotal,
    totalContributionsCents: Math.round(contributionsTotal * 100),
    duesOutstandingCents,
    duesCollected30dCents: duesCollected30d,
  };
}
