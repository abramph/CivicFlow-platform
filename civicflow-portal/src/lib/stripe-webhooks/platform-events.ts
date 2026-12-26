import type Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { createAuditEvent } from "@/lib/audit";
import { recordDuesPayment } from "@/lib/dues-payments";
import { invoiceSubscriptionId } from "./invoice";
import { currentContributionTargets, currentMemberId, lockOldestOpenCharge, recordOnce, waitForRelatedEvent, type StripeEventContext } from "./ledger";
import { duesDispute, duesPaymentOfIntent, duesRefund, paymentDayOf } from "./dues-payments";
import { readSubscription, syncSubscription } from "./sync-subscription";

/** Event types handled here; the recovery job looks for missed ones of these. */
export const PLATFORM_EVENT_TYPES = [
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.payment_failed",
  "invoice.paid",
  "charge.refunded",
  "charge.dispute.created",
  "charge.dispute.closed",
  // A gift refund that was pending, or that the bank refused later (Stripe also sends refund.failed then).
  "refund.updated",
] as const;

async function syncAndAudit(
  context: StripeEventContext,
  stripe: Stripe,
  stripeSubscriptionId: string,
  options: { orgIdOverride?: string; lastKnown?: Stripe.Subscription } = {}
) {
  const { event } = context;
  const result = await syncSubscription(await readSubscription(stripe, stripeSubscriptionId, options.lastKnown), options.orgIdOverride);
  if (result.outcome === "unmatched") {
    console.error(JSON.stringify({ event: "stripe_subscription_unmatched", stripeEventId: event.id, stripeSubscriptionId }));
    context.review("The subscription doesn't belong to any organization we know");
    return;
  }
  if (result.outcome === "giving") {
    waitForRelatedEvent(context, "A recurring gift's checkout hasn't been recorded yet");
    return;
  }
  if (result.outcome === "stale") return;
  if (result.unknownPrice) {
    console.error(JSON.stringify({ event: "stripe_unknown_plan_price", stripeEventId: event.id, stripeSubscriptionId, organizationId: result.orgId }));
    context.review("The subscription's price isn't one of the configured plans");
  }
  await createAuditEvent({
    organizationId: result.orgId,
    action: "update",
    entityType: "subscription",
    entityId: result.record.id,
    metadata: { eventType: event.type, stripeSubscriptionId, status: result.record.status },
  });
}

/**
 * Events on Unestra's own Stripe account. Called by the webhook route and by
 * the recovery job, always through handleStripeEvent(). Must be repeatable:
 * see ledger.ts.
 */
export async function processPlatformEvent(context: StripeEventContext, stripe: Stripe): Promise<void> {
  const { event } = context;
  const duesPaymentPaidBy = (paymentIntentId: string) => duesPaymentOfIntent({ account: null, paymentIntentId, stripe: async () => stripe });
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      const orgId = session.metadata?.organizationId;

      // CORE-GIVE-D: setup-mode session completing a payment-method update.
      if (session.mode === "setup" && session.metadata?.paymentType === "giving-method-update") {
        const setupIntentId =
          typeof session.setup_intent === "string" ? session.setup_intent : (session.setup_intent?.id ?? null);
        if (orgId && session.metadata?.scheduleId && setupIntentId) {
          const { applyPaymentMethodUpdate } = await import("@/lib/giving/recurring-self-service");
          const applied = await applyPaymentMethodUpdate({
            organizationId: orgId,
            scheduleId: session.metadata.scheduleId,
            setupIntentId,
          });
          if (applied === "REJECTED") {
            console.error(JSON.stringify({ event: "giving_pm_update_rejected", sessionId: session.id, orgId }));
            context.review("A saved payment method could not be updated");
          }
        }
        break;
      }

      // CORE-GIVE-C: a giving-recurring checkout is MEMBER MONEY — it must
      // never be upserted into the SaaS Subscription table. Link it to our
      // schedule (resolved org-scoped: the §50 cross-check) instead.
      //
      // CONNECT-D: new recurring giving checkout sessions are now created
      // against the org's connected account (see
      // src/app/api/giving/recurring/checkout/route.ts), so their events
      // arrive on /api/webhooks/stripe-connect instead, which has its own
      // copy of this branch. UNLIKE CONNECT-C's one-time/public giving
      // (where the audit proved zero real platform-account transactions
      // existed), this branch is kept here rather than removed — it
      // remains the only path for any recurring schedule that was already
      // running on the platform account before CONNECT-D shipped.
      if (session.metadata?.paymentType === "giving-recurring") {
        if (session.subscription && orgId && session.metadata?.scheduleId) {
          const subId =
            typeof session.subscription === "string" ? session.subscription : session.subscription.id;
          const { linkScheduleFromCheckout } = await import("@/lib/giving/recurring");
          const linked = await linkScheduleFromCheckout({
            scheduleId: session.metadata.scheduleId,
            organizationId: orgId,
            providerSubscriptionId: subId,
            providerCustomerId: typeof session.customer === "string" ? session.customer : (session.customer?.id ?? null),
          });
          if (linked === "REJECTED") {
            console.error(JSON.stringify({ event: "giving_recurring_link_rejected", sessionId: session.id, orgId }));
            context.review("A recurring gift checkout could not be linked to its schedule");
          }
          await createAuditEvent({
            organizationId: orgId,
            action: "update",
            entityType: "stripe_webhook",
            entityId: session.id,
            metadata: { eventType: event.type, givingRecurring: true, outcome: linked },
          });
        }
        break;
      }

      if (session.subscription) {
        const subId = typeof session.subscription === "string" ? session.subscription : session.subscription.id;
        await syncAndAudit(context, stripe, subId, { orgIdOverride: orgId ?? undefined });
      }

      // CONNECT-C: one-time member Giving and public Giving now create
      // their checkout sessions against the organization's OWN connected
      // account (direct charges — see src/app/api/giving/checkout/route.ts
      // and src/app/api/public/give/route.ts). Their
      // checkout.session.completed events therefore arrive ONLY on
      // /api/webhooks/stripe-connect (subscribed to "Events on connected
      // accounts"), never here (this endpoint is "Events on your account"
      // only) — the paymentType === "giving" / "public-giving" branches
      // that used to live here were removed rather than left as dead code.
      // See docs/stripe-connect-architecture.md's CONNECT-C entry.

      // Record a Contribution (or, for dues, a DuesPayment applied to the
      // member's balance) when a payment link checkout completes.
      const paymentLinkId = session.metadata?.paymentLinkId;
      const paymentType = session.metadata?.paymentType || null;
      const payingMemberId = session.metadata?.memberId || null;

      if (paymentLinkId && orgId && session.payment_status === "paid") {
        const amountDollars = (session.amount_total ?? 0) / 100;
        if (paymentType === "dues" && payingMemberId && !(await currentMemberId(orgId, payingMemberId))) {
          context.review("Dues were paid for a member who has since been deleted; nothing was recorded");
          break;
        }

        const paidOn = await paymentDayOf(event, orgId);
        // The payment and the link's use count are recorded together, once
        // per checkout, however often this event is processed.
        await recordOnce(`payment-link:${session.id}`, event.id, async (tx) => {
          if (paymentType === "dues" && payingMemberId) {
            // Recorded by the version before recordOnce() existed.
            if (await tx.duesPayment.findFirst({ where: { organizationId: orgId, reference: session.id }, select: { id: true } })) return;
            // The charge is resolved now, not at checkout: it may have been
            // paid through another channel in the meantime.
            const charge = await lockOldestOpenCharge(tx, orgId, payingMemberId);
            await recordDuesPayment(
              {
                organizationId: orgId,
                memberId: payingMemberId,
                duesChargeId: charge?.id ?? null,
                amount: amountDollars,
                paymentDate: paidOn,
                method: "STRIPE",
                reference: session.id,
                providerPaymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null),
                notes: `Paid by card via payment link ${paymentLinkId}`,
                charge,
                overpaymentConfirmed: true,
              },
              tx
            );
          } else {
            const { campaignId, eventId } = await currentContributionTargets(tx, orgId, session.metadata);
            const contributorName = session.metadata?.contributorName || null;
            const contributorEmail = typeof session.customer_details?.email === "string" ? session.customer_details.email : null;
            await tx.contribution.create({
              data: {
                organizationId: orgId,
                amount: amountDollars,
                contributionDate: paidOn,
                paymentMethod: "STRIPE",
                source: campaignId ? "CAMPAIGN_PAGE" : eventId ? "EVENT_PAGE" : "MANUAL",
                campaignId: campaignId || null,
                eventId: eventId || null,
                contributorName: contributorName || (contributorEmail ? contributorEmail : null),
                notes: `Payment link: ${paymentLinkId}`,
                receiptRequested: Boolean(contributorEmail),
              },
            });
          }
          await tx.paymentLink.updateMany({ where: { id: paymentLinkId, organizationId: orgId }, data: { useCount: { increment: 1 } } });
        });
      }

      if (orgId) {
        await createAuditEvent({
          organizationId: orgId,
          action: "update",
          entityType: "stripe_webhook",
          entityId: session.id,
          metadata: { eventType: event.type, paymentLinkId: paymentLinkId ?? null },
        });
      }
      break;
    }

    case "customer.subscription.created":
    case "customer.subscription.updated": {
      const sub = event.data.object as Stripe.Subscription;
      // CORE-GIVE-C: giving subscriptions mirror onto the schedule and must
      // never create/patch a SaaS Subscription row.
      if (sub.metadata?.paymentType === "giving-recurring") {
        const { syncScheduleFromSubscription } = await import("@/lib/giving/recurring");
        await syncScheduleFromSubscription({
          providerSubscriptionId: sub.id,
          providerStatus: sub.status,
          cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
          deleted: false,
          // Fault 4: a gift whose set-up notice was lost is linked here.
          setup: {
            scheduleId: sub.metadata.scheduleId,
            organizationId: sub.metadata.organizationId ?? null,
            providerCustomerId: typeof sub.customer === "string" ? sub.customer : (sub.customer?.id ?? null),
          },
        });
        break;
      }
      await syncAndAudit(context, stripe, sub.id);
      break;
    }

    case "customer.subscription.deleted": {
      const sub = event.data.object as Stripe.Subscription;
      if (sub.metadata?.paymentType === "giving-recurring") {
        const { syncScheduleFromSubscription } = await import("@/lib/giving/recurring");
        const synced = await syncScheduleFromSubscription({
          providerSubscriptionId: sub.id,
          providerStatus: sub.status,
          cancelAtPeriodEnd: false,
          deleted: true,
        });
        if (synced === "NOT_GIVING") waitForRelatedEvent(context, "A recurring gift's checkout hasn't been recorded yet");
        break;
      }
      await syncAndAudit(context, stripe, sub.id, { lastKnown: sub });
      break;
    }

    case "invoice.payment_failed": {
      const invoice = event.data.object as Stripe.Invoice;
      const subId = invoiceSubscriptionId(invoice);
      if (subId) {
        // CORE-GIVE-C: failed voluntary giving is a schedule status, NEVER
        // a debt (§16) — and never a SaaS past_due.
        const { markRecurringInvoiceFailed } = await import("@/lib/giving/recurring");
        const givingOutcome = await markRecurringInvoiceFailed({
          providerSubscriptionId: subId,
          providerInvoiceId: invoice.id,
          requiresAction: invoice.status === "open" && Boolean((invoice as { payment_intent?: unknown }).payment_intent),
        });
        if (givingOutcome === "MARKED") break;
      }
      if (subId) {
        // The invoice may have been paid since; ask Stripe rather than
        // assume the subscription is past due.
        await syncAndAudit(context, stripe, subId);
        // No PII — Stripe ids and cents only, never card/customer details.
        console.warn(
          JSON.stringify({
            event: "stripe_invoice_payment_failed",
            stripeSubscriptionId: subId,
            stripeInvoiceId: invoice.id,
            amountDue: invoice.amount_due,
          })
        );
      }
      break;
    }

    case "invoice.paid": {
      const invoice = event.data.object as Stripe.Invoice;
      const subId = invoiceSubscriptionId(invoice);
      if (subId) {
        // CORE-GIVE-C: recurring giving invoice → durable Contribution,
        // idempotent on the invoice id; the schedule is resolved by OUR
        // unique providerSubscriptionId, never by trusting metadata.
        const { recordRecurringInvoicePaid } = await import("@/lib/giving/recurring");
        const givingResult = await recordRecurringInvoicePaid({
          paidAt: new Date(event.created * 1000),
          providerSubscriptionId: subId,
          providerInvoiceId: invoice.id,
          amountPaidCents: invoice.amount_paid ?? 0,
          currency: invoice.currency ?? "usd",
          periodEnd: invoice.lines?.data?.[0]?.period?.end ?? null,
          paymentIntentId:
            typeof (invoice as { payment_intent?: unknown }).payment_intent === "string"
              ? ((invoice as { payment_intent?: string }).payment_intent ?? null)
              : null,
        });
        if (givingResult.outcome !== "NOT_GIVING") {
          if (givingResult.outcome === "REJECTED") {
            console.error(JSON.stringify({ event: "giving_invoice_rejected", stripeInvoiceId: invoice.id }));
            context.review("A recurring gift was paid but not recorded (invoice rejected)");
          }
          break;
        }
        await syncAndAudit(context, stripe, subId);
      }
      break;
    }

    case "charge.refunded": {
      // CORE-GIVE-K (§34): provider-truth refund state. The charge's
      // payment intent locates OUR contribution; org comes from the
      // contribution row itself, never from unverified metadata.
      //
      // The event payload's own `charge.refunds` is expand-only and comes
      // back EMPTY on our real webhook delivery (confirmed against a live
      // test-mode charge, 2026-08) — Stripe's own docs say as much:
      // "Listen to refund.created for information about the refund."
      // Rather than fall back to a synthetic charge-derived id (which
      // can't distinguish two different refunds on the same charge — the
      // exact bug this replaces), re-fetch the charge with an explicit
      // expand so every refund is applied under its OWN real `refund.id`.
      // applyProviderRefund's unique constraint makes re-processing
      // already-applied refunds on every charge.refunded delivery a safe
      // no-op, so this is also naturally replay- and reorder-safe.
      const charge = event.data.object as Stripe.Charge;
      const paymentIntentId = typeof charge.payment_intent === "string" ? charge.payment_intent : (charge.payment_intent?.id ?? null);
      if (paymentIntentId) {
        const contribution = await prisma.contribution.findFirst({
          where: { providerPaymentIntentId: paymentIntentId },
          select: { organizationId: true },
        });
        if (contribution) {
          const fullCharge = await stripe.charges.retrieve(charge.id, { expand: ["refunds"] });
          const { applyProviderRefund } = await import("@/lib/giving/refunds");
          for (const refund of fullCharge.refunds?.data ?? []) {
            await applyProviderRefund({
              organizationId: contribution.organizationId,
              providerPaymentIntentId: paymentIntentId,
              providerRefundId: refund.id,
              amountRefundedCents: refund.amount,
              status: refund.status ?? "unknown",
              source: "charge.refunded",
              refundKey: refund.metadata?.refundKey,
              failureReason: refund.failure_reason,
              refundedAt: refund.created ? new Date(refund.created * 1000) : null,
            });
          }
        } else {
          const duesPaymentId = await duesPaymentPaidBy(paymentIntentId);
          if (duesPaymentId) {
            const fullCharge = await stripe.charges.retrieve(charge.id, { expand: ["refunds"] });
            const { applyProviderDuesRefund } = await import("@/lib/dues-corrections");
            for (const refund of fullCharge.refunds?.data ?? []) await applyProviderDuesRefund(duesPaymentId, duesRefund(refund));
          }
        }
      }
      break;
    }

    case "refund.updated":
    // Newer than the installed Stripe library's list of events.
    case "refund.failed" as "refund.updated": {
      const refund = event.data.object as Stripe.Refund;
      const paymentIntentId = typeof refund.payment_intent === "string" ? refund.payment_intent : (refund.payment_intent?.id ?? null);
      const contribution = paymentIntentId
        ? await prisma.contribution.findFirst({ where: { providerPaymentIntentId: paymentIntentId }, select: { organizationId: true } })
        : null;
      if (paymentIntentId && contribution) {
        const { applyProviderRefund } = await import("@/lib/giving/refunds");
        await applyProviderRefund({
          organizationId: contribution.organizationId,
          providerPaymentIntentId: paymentIntentId,
          providerRefundId: refund.id,
          amountRefundedCents: refund.amount,
          status: refund.status ?? "unknown",
          source: "refund.updated",
          refundKey: refund.metadata?.refundKey,
          failureReason: refund.failure_reason,
          refundedAt: refund.created ? new Date(refund.created * 1000) : null,
        });
      } else if (paymentIntentId) {
        const duesPaymentId = await duesPaymentPaidBy(paymentIntentId);
        if (duesPaymentId) {
          const { applyProviderDuesRefund } = await import("@/lib/dues-corrections");
          await applyProviderDuesRefund(duesPaymentId, duesRefund(refund));
        }
      }
      break;
    }

    case "charge.dispute.created":
    case "charge.dispute.closed": {
      // CORE-GIVE-K (§35): mirror the provider's dispute state; the row
      // is never hidden or removed.
      const dispute = event.data.object as Stripe.Dispute;
      const paymentIntentId = typeof dispute.payment_intent === "string" ? dispute.payment_intent : (dispute.payment_intent?.id ?? null);
      if (paymentIntentId) {
        const contribution = await prisma.contribution.findFirst({
          where: { providerPaymentIntentId: paymentIntentId },
          select: { organizationId: true },
        });
        if (contribution) {
          const { applyDisputeStatus } = await import("@/lib/giving/refunds");
          await applyDisputeStatus({
            organizationId: contribution.organizationId,
            providerPaymentIntentId: paymentIntentId,
            disputeStatus: dispute.status ?? "unknown", at: event.created ? new Date(event.created * 1000) : null,
          });
        } else {
          const duesPaymentId = await duesPaymentPaidBy(paymentIntentId);
          if (duesPaymentId) {
            const { applyProviderDuesDispute } = await import("@/lib/dues-corrections");
            await applyProviderDuesDispute(duesPaymentId, duesDispute(event, dispute));
          }
        }
      }
      break;
    }

    default:
      break;
  }
}
