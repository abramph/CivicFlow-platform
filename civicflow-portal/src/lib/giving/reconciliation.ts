import type Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { getStripe } from "@/lib/stripe";
import { formatMomentDate } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";

/**
 * CORE-GIVE-F — the §51 reconciliation view. COMPUTED, read-only: nothing
 * here auto-corrects a financial discrepancy — it names them for a human.
 * Classification: MATCHED (implicit — not listed) / NEEDS_REVIEW /
 * PROVIDER_ONLY / UNESTRA_ONLY. REFUND_MISMATCH arrives with refunds (K).
 */

export interface ReconciliationItem {
  classification: "NEEDS_REVIEW" | "PROVIDER_ONLY" | "UNESTRA_ONLY";
  kind: string;
  description: string;
  reference: string;
  occurredAt: Date | null;
}

export async function getReconciliationReport(organizationId: string): Promise<{
  generatedAt: Date;
  items: ReconciliationItem[];
  checkedProviderWindowDays: number;
}> {
  const items: ReconciliationItem[] = [];
  const dayMs = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const timeZone = await getOrganizationTimeZone(organizationId);

  // ── Unestra-side anomalies ────────────────────────────────────────────────
  const [abandonedSetups, failedSchedules, numberlessProviderRows] = await Promise.all([
    prisma.recurringContributionSchedule.findMany({
      where: { organizationId, status: "PENDING_SETUP", createdAt: { lt: new Date(now - dayMs) } },
      select: { id: true, createdAt: true, amount: true, frequency: true },
      take: 50,
    }),
    prisma.recurringContributionSchedule.findMany({
      where: { organizationId, status: { in: ["PAYMENT_FAILED", "PAYMENT_ACTION_REQUIRED"] } },
      select: { id: true, lastAttemptAt: true, failureCount: true, fund: { select: { name: true } } },
      take: 50,
    }),
    prisma.contribution.findMany({
      where: {
        organizationId,
        contributionNumber: null,
        OR: [{ providerPaymentIntentId: { not: null } }, { providerInvoiceId: { not: null } }],
        fundId: { not: null },
      },
      select: { id: true, createdAt: true, providerPaymentIntentId: true },
      take: 50,
    }),
  ]);

  for (const schedule of abandonedSetups) {
    items.push({
      classification: "UNESTRA_ONLY",
      kind: "abandoned_recurring_setup",
      description: `Recurring setup started ${formatMomentDate(schedule.createdAt, timeZone)} ($${Number(schedule.amount)} ${schedule.frequency.toLowerCase()}) was never completed at the provider.`,
      reference: schedule.id,
      occurredAt: schedule.createdAt,
    });
  }
  for (const schedule of failedSchedules) {
    items.push({
      classification: "NEEDS_REVIEW",
      kind: "failed_recurring_payment",
      description: `Recurring contribution to ${schedule.fund.name} has ${schedule.failureCount} failed attempt(s) — the member has been notified; no debt accrues.`,
      reference: schedule.id,
      occurredAt: schedule.lastAttemptAt,
    });
  }
  for (const row of numberlessProviderRows) {
    items.push({
      classification: "NEEDS_REVIEW",
      kind: "missing_contribution_number",
      description: "A provider-processed contribution has no contribution number (unexpected for module-recorded rows).",
      reference: row.providerPaymentIntentId ?? row.id,
      occurredAt: row.createdAt,
    });
  }

  // Duplicate provider references (should be impossible — the idempotency
  // belt prevents it; surfacing proves it).
  const duplicates = await prisma.contribution.groupBy({
    by: ["providerPaymentIntentId"],
    where: { organizationId, providerPaymentIntentId: { not: null } },
    _count: true,
    having: { providerPaymentIntentId: { _count: { gt: 1 } } },
  });
  for (const duplicate of duplicates) {
    items.push({
      classification: "NEEDS_REVIEW",
      kind: "duplicate_provider_reference",
      description: "Two contributions share one provider payment reference — investigate before statements.",
      reference: duplicate.providerPaymentIntentId ?? "",
      occurredAt: null,
    });
  }

  // ── Provider-side sweep (last 7 days) ─────────────────────────────────────
  // CONNECT-H: this org's giving now lives on ITS OWN connected account
  // (once connected/charges-enabled) — sweeping the platform account alone
  // would be blind to everything created since CONNECT-C/D. Falls back to
  // the platform client for orgs never connected (nothing to find there
  // either, but the sweep still runs rather than erroring the whole report).
  const stripeAccountRow = await prisma.organizationStripeAccount.findUnique({
    where: { organizationId },
    select: { stripeAccountId: true, accountMode: true, chargesEnabled: true, disabledAt: true },
  });
  const stripeAccountOptions =
    stripeAccountRow?.chargesEnabled && !stripeAccountRow.disabledAt
      ? { stripeAccount: stripeAccountRow.stripeAccountId }
      : undefined;
  const stripe = stripeAccountOptions
    ? await (await import("@/lib/payments/stripe-connect")).getStripeForMode(stripeAccountRow!.accountMode as "test" | "live")
    : getStripe();
  const since = Math.floor((now - 7 * dayMs) / 1000);
  try {
    // CORE-GIVE-K hardening: bounded auto-pagination instead of a single
    // silent 100-event page. A hard cap keeps the sweep O(bounded) on the
    // shared platform account; hitting it is REPORTED, never silent.
    const SWEEP_CAP = 500;
    const sessions: Stripe.Checkout.Session[] = [];
    let truncated = false;
    let startingAfter: string | undefined;
    for (;;) {
      const page = await stripe.checkout.sessions.list(
        {
          created: { gte: since },
          limit: 100,
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        },
        stripeAccountOptions
      );
      sessions.push(...page.data);
      if (sessions.length >= SWEEP_CAP) {
        truncated = sessions.length > SWEEP_CAP || Boolean(page.has_more);
        sessions.length = Math.min(sessions.length, SWEEP_CAP);
        break;
      }
      if (!page.has_more || page.data.length === 0) break;
      startingAfter = page.data[page.data.length - 1].id;
    }
    if (truncated) {
      const { logGivingEvent } = await import("./telemetry");
      logGivingEvent("GIVING_RECONCILIATION_TRUNCATED", { organizationId, count: SWEEP_CAP });
      items.push({
        classification: "NEEDS_REVIEW",
        kind: "provider_sweep_truncated",
        description: `The provider sweep examined the ${SWEEP_CAP} most recent platform checkout events; older events in the window were not swept this run.`,
        reference: "stripe",
        occurredAt: new Date(),
      });
    }
    for (const session of sessions) {
      if (session.metadata?.organizationId !== organizationId) continue;
      if (session.metadata?.paymentType !== "giving" && session.metadata?.paymentType !== "public-giving") continue;
      if (session.payment_status !== "paid") continue;
      const reference = typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? session.id);
      const recorded = await prisma.contribution.findFirst({
        where: { organizationId, providerPaymentIntentId: reference },
        select: { id: true },
      });
      if (!recorded) {
        const { logGivingEvent } = await import("./telemetry");
        logGivingEvent("GIVING_RECONCILIATION_MISMATCH", { organizationId, sessionId: session.id, reason: "paid_session_unrecorded" });
        items.push({
          classification: "PROVIDER_ONLY",
          kind: "paid_session_unrecorded",
          description: `A paid giving checkout (${((session.amount_total ?? 0) / 100).toFixed(2)} ${session.currency?.toUpperCase() ?? "USD"}) has no recorded contribution — check webhook delivery.`,
          reference,
          occurredAt: session.created ? new Date(session.created * 1000) : null,
        });
      }
    }

    const schedules = await prisma.recurringContributionSchedule.findMany({
      where: { organizationId, providerSubscriptionId: { not: null } },
      select: { providerSubscriptionId: true },
    });
    const ourSubscriptionIds = new Set(schedules.map((schedule) => schedule.providerSubscriptionId));
    const invoices = await stripe.invoices.list({ created: { gte: since }, status: "paid", limit: 100 }, stripeAccountOptions);
    for (const invoice of invoices.data) {
      const subId = typeof invoice.subscription === "string" ? invoice.subscription : null;
      if (!subId || !ourSubscriptionIds.has(subId)) continue;
      const recorded = await prisma.contribution.findFirst({
        where: { organizationId, providerInvoiceId: invoice.id },
        select: { id: true },
      });
      if (!recorded) {
        items.push({
          classification: "PROVIDER_ONLY",
          kind: "paid_invoice_unrecorded",
          description: `A paid recurring-giving invoice (${((invoice.amount_paid ?? 0) / 100).toFixed(2)}) has no recorded contribution — check webhook delivery.`,
          reference: invoice.id ?? "",
          occurredAt: invoice.created ? new Date(invoice.created * 1000) : null,
        });
      }
    }
  } catch {
    items.push({
      classification: "NEEDS_REVIEW",
      kind: "provider_sweep_unavailable",
      description: "The provider-side sweep could not run — Unestra-side checks above are still valid.",
      reference: "stripe",
      occurredAt: new Date(),
    });
  }

  return { generatedAt: new Date(), items, checkedProviderWindowDays: 7 };
}
