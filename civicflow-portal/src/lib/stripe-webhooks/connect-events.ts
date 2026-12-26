import type Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { createAuditEvent } from "@/lib/audit";
import { invoiceSubscriptionId, isGivingInvoice } from "./invoice";
import { currentContributionTargets, currentMemberId, lockOldestOpenCharge, recordOnce, serializeOn, waitForRelatedEvent, type StripeEventContext } from "./ledger";
import { duesDispute, duesPaymentOfIntent, duesRefund, paymentDayOf } from "./dues-payments";

/** Event types handled here; the recovery job looks for missed ones of these. */
export const CONNECT_EVENT_TYPES = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  "charge.refunded",
  "charge.dispute.created",
  "charge.dispute.closed",
  // A gift refund that was pending, or any refund that the bank refused later (Stripe also sends refund.failed then).
  "refund.updated",
] as const;

/** How long a first payment waits for its checkout; well below the time Stripe gives us to answer. */
const SETUP_WAITS = 4;
const SETUP_WAIT_MS = 1000;

/** An organization's own Stripe account can hold subscriptions that have
 *  nothing to do with us; only ours are worth waiting for. */
async function invoiceIsOurs(invoice: Stripe.Invoice, subscriptionId: string, account: { stripeAccountId: string; accountMode: string | null }) {
  const known = isGivingInvoice(invoice);
  if (known !== null) return known;
  const { getStripeForMode } = await import("@/lib/payments/stripe-connect");
  const stripe = await getStripeForMode((account.accountMode as "test" | "live") ?? "live");
  try {
    const subscription = await stripe.subscriptions.retrieve(subscriptionId, {}, { stripeAccount: account.stripeAccountId });
    return subscription.metadata?.paymentType === "giving-recurring";
  } catch (error) {
    // Stripe will never tell us, so let a person decide after the wait.
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status >= 400 && status < 500 && status !== 429) return true;
    throw error;
  }
}

/** Volunteer payments that our checks refused go on the officers' review list too. */
async function flagVolunteerPayment(session: Stripe.Checkout.Session, organizationId: string, reason: string) {
  const type = session.metadata?.paymentType;
  if (type !== "pta-volunteer-buyout" && type !== "pta-volunteer-assessment") return;
  const { flagVolunteerPaymentNotCredited } = await import("@/lib/labs/pta/volunteer-hours/payment-review");
  await flagVolunteerPaymentNotCredited({
    organizationId,
    metadata: session.metadata,
    amountTotalCents: session.amount_total ?? 0,
    providerPaymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null),
    providerSessionId: session.id,
    reason,
  });
}

const idOf = (value: string | { id: string } | null | undefined) => (typeof value === "string" ? value : (value?.id ?? null));

/**
 * What a charge we can't match was for, if our own checkout made it, and
 * whether its payment is still to be recorded. One that was recorded without
 * its payment number never will match, so waiting for it is no use.
 */
async function purposeOfCharge(
  charge: Stripe.Charge,
  paymentIntentId: string,
  account: { organizationId: string; stripeAccountId: string; accountMode: string | null }
): Promise<{ purpose: string; expected: boolean } | null> {
  const { organizationId, stripeAccountId } = account;
  const label = charge.metadata?.paymentType;
  if (label) return { purpose: label, expected: ["giving", "public-giving", "dues"].includes(label) };

  const { getStripeForMode } = await import("@/lib/payments/stripe-connect");
  const stripe = await getStripeForMode((account.accountMode as "test" | "live") ?? "live");
  // Recorded while we were looking: the next attempt finds it.
  const recordedMeanwhile = async () =>
    (await prisma.contribution.count({ where: { organizationId, providerPaymentIntentId: paymentIntentId, stripeConnectedAccountId: stripeAccountId } })) > 0;

  const invoiceId = idOf((charge as { invoice?: string | { id: string } | null }).invoice);
  if (invoiceId) {
    if (await prisma.contribution.count({ where: { organizationId, providerInvoiceId: invoiceId } })) {
      return { purpose: "giving-recurring", expected: await recordedMeanwhile() };
    }
    const invoice = await stripe.invoices.retrieve(invoiceId, {}, { stripeAccount: stripeAccountId });
    const subscriptionId = invoiceSubscriptionId(invoice);
    return subscriptionId && (await invoiceIsOurs(invoice, subscriptionId, account)) ? { purpose: "giving-recurring", expected: true } : null;
  }

  // Checkouts for dues and payment links don't label the charge.
  const sessions = await stripe.checkout.sessions.list({ payment_intent: paymentIntentId, limit: 1 }, { stripeAccount: stripeAccountId });
  const session = sessions.data[0];
  if (session?.metadata?.paymentLinkId) {
    const recorded = await prisma.stripeProcessedEffect.count({ where: { key: `payment-link:${session.id}` } });
    return { purpose: session.metadata.paymentType || "payment-link", expected: !recorded || (await recordedMeanwhile()) };
  }
  const purpose = session?.metadata?.paymentType;
  return purpose ? { purpose, expected: ["giving", "public-giving", "dues"].includes(purpose) } : null;
}

/**
 * Events on an organization's own (connected) Stripe account. The caller has
 * already resolved the account to an organization from our own records. Called
 * by the webhook route and by the recovery job, always through
 * handleStripeEvent(). Must be repeatable: see ledger.ts.
 */
export async function processConnectEvent(
  context: StripeEventContext,
  accountRow: { organizationId: string; stripeAccountId: string; accountMode: string | null }
): Promise<void> {
  const { event } = context;
  const { organizationId, stripeAccountId: connectedAccountId } = accountRow;
  const eventAccount = { organizationId, stripeAccountId: connectedAccountId };
  // A test-mode event must never be recorded for a live account, or the reverse.
  if (accountRow.accountMode && typeof event.livemode === "boolean" && event.livemode !== (accountRow.accountMode === "live")) {
    context.review("The event's mode (test or live) doesn't match the organization's Stripe account; nothing was recorded");
    return;
  }
  const accountStripe = async () => {
    const { getStripeForMode } = await import("@/lib/payments/stripe-connect");
    return getStripeForMode((accountRow.accountMode as "test" | "live") ?? "live");
  };
  const duesPaymentPaidBy = (paymentIntentId: string) => duesPaymentOfIntent({ account: { organizationId, stripeAccountId: connectedAccountId }, paymentIntentId, stripe: accountStripe });
  switch (event.type) {
    // ACH (§2): us_bank_account debits settle asynchronously — Stripe
    // fires checkout.session.completed with payment_status "unpaid",
    // then async_payment_succeeded (or _failed) days later. The recording
    // logic below keys on payment_status === "paid", so an ACH session
    // records NOTHING at completion and everything at settlement — the
    // member's obligation is allocated only by the authoritative
    // successful-payment event.
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;

      // ACH in flight: explicit Processing state on our first-party
      // record; no allocation.
      if (session.mode === "payment" && session.payment_status === "unpaid") {
        const { markPendingProcessing } = await import("@/lib/payments/pending-payments");
        await markPendingProcessing(session.id);
        break;
      }

      // §20: metadata must AGREE with the account-resolved tenant. A
      // mismatch is rejected and logged; nothing is recorded from either
      // side alone.
      if (session.metadata?.organizationId && session.metadata.organizationId !== organizationId) {
        console.error(
          JSON.stringify({
            event: "stripe_connect_webhook_tenant_mismatch",
            stripeAccountId: connectedAccountId,
            metadataOrgId: session.metadata.organizationId,
            resolvedOrgId: organizationId,
            stripeEventId: event.id,
          })
        );
        context.review("The payment names a different organization than the Stripe account; nothing was recorded");
        break;
      }

      // COST-POLICY v2 (§10): settle Unestra's first-party pending record
      // before ANY recording. NOT_FOUND = legacy session (metadata
      // cross-checks below still apply, unchanged). MISMATCH = the paid
      // total or account differs from what was authorized — record
      // NOTHING; the reason is preserved on the PendingPayment row.
      let settledPendingPaymentId: string | null = null;
      let settledCoverageCents = 0;
      if (session.mode === "payment" && session.payment_status === "paid") {
        const { settlePendingPaymentBySession } = await import("@/lib/payments/pending-payments");
        const settlement = await settlePendingPaymentBySession({
          stripeSessionId: session.id,
          paidTotalCents: session.amount_total ?? 0,
          stripeConnectedAccountId: connectedAccountId,
        });
        if (settlement.outcome === "MISMATCH") {
          console.error(
            JSON.stringify({
              event: "cost_policy_pending_mismatch",
              sessionId: session.id,
              organizationId,
              reason: settlement.reason,
            })
          );
          context.review("The amount paid differs from what was authorized; nothing was recorded");
          await flagVolunteerPayment(session, organizationId, settlement.reason);
          await createAuditEvent({
            organizationId,
            action: "update",
            entityType: "stripe_webhook",
            entityId: session.id,
            metadata: { eventType: event.type, connected: true, outcome: "PENDING_MISMATCH", reason: settlement.reason },
          });
          break;
        }
        if (settlement.outcome !== "NOT_FOUND" && (session.currency ?? "usd") !== "usd") {
          console.error(
            JSON.stringify({ event: "cost_policy_currency_rejected", sessionId: session.id, organizationId, currency: session.currency })
          );
          context.review("The payment was in another currency; nothing was recorded");
          await flagVolunteerPayment(session, organizationId, `paid in ${session.currency}`);
          break;
        }
        if (settlement.outcome === "SETTLED" || settlement.outcome === "ALREADY_COMPLETED") {
          settledPendingPaymentId = settlement.record.id;
          settledCoverageCents = settlement.record.processingCostCents;
        }
      }

      // CONNECT-D: setup-mode session completing a recurring payment-method
      // update (mirrors the platform webhook's giving-method-update branch).
      if (session.mode === "setup" && session.metadata?.paymentType === "giving-method-update") {
        const setupIntentId =
          typeof session.setup_intent === "string" ? session.setup_intent : (session.setup_intent?.id ?? null);
        if (session.metadata?.scheduleId && setupIntentId) {
          const { applyPaymentMethodUpdate } = await import("@/lib/giving/recurring-self-service");
          const applied = await applyPaymentMethodUpdate({
            organizationId,
            scheduleId: session.metadata.scheduleId,
            setupIntentId,
          });
          if (applied === "REJECTED") {
            console.error(
              JSON.stringify({ event: "giving_pm_update_connect_webhook_rejected", sessionId: session.id, organizationId })
            );
            context.review("A saved payment method could not be updated");
          }
        }
        break;
      }

      // CONNECT-D: a giving-recurring checkout is MEMBER MONEY — it must
      // never be upserted into the SaaS Subscription table (which only
      // ever lives on the platform account and can never appear here).
      if (session.metadata?.paymentType === "giving-recurring") {
        if (session.subscription && session.metadata?.scheduleId) {
          const subId = typeof session.subscription === "string" ? session.subscription : session.subscription.id;
          const { linkScheduleFromCheckout } = await import("@/lib/giving/recurring");
          const linked = await linkScheduleFromCheckout({
            scheduleId: session.metadata.scheduleId,
            organizationId,
            providerSubscriptionId: subId,
            providerCustomerId: typeof session.customer === "string" ? session.customer : (session.customer?.id ?? null),
            stripeConnectedAccountId: connectedAccountId,
          });
          if (linked === "REJECTED") {
            console.error(
              JSON.stringify({ event: "giving_recurring_connect_webhook_link_rejected", sessionId: session.id, organizationId })
            );
            context.review("A recurring gift checkout could not be linked to its schedule");
          }
          await createAuditEvent({
            organizationId,
            action: "update",
            entityType: "stripe_webhook",
            entityId: session.id,
            metadata: { eventType: event.type, givingRecurring: true, connected: true, outcome: linked },
          });
        }
        break;
      }

      if (session.metadata?.paymentType === "giving" && session.payment_status === "paid") {
        const { recordGivingContribution } = await import("@/lib/giving/checkout");
        const result = await serializeOn(`gift:${organizationId}:${session.id}`, async () =>
          recordGivingContribution({
          paidAt: new Date(event.created * 1000),
          organizationId,
          fundId: session.metadata?.givingFundId ?? "",
          programId: session.metadata?.givingProgramId || null,
          memberId: await currentMemberId(organizationId, session.metadata?.memberId),
          contributorUserId: session.metadata?.contributorUserId || null,
          pledgeId: session.metadata?.givingPledgeId || null,
          anonymityMode: session.metadata?.anonymityMode || null,
          memo: session.metadata?.givingMemo || null,
          amountTotalCents: session.amount_total ?? 0,
          currency: session.currency ?? "usd",
          providerPaymentIntentId:
            typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null),
          providerSessionId: session.id,
          stripeConnectedAccountId: connectedAccountId,
          // CONNECT-F: base/coverage split snapshotted at checkout time.
          baseAmountCents: session.metadata?.givingBaseAmountCents ? Number(session.metadata.givingBaseAmountCents) : null,
          coverageAmountCents: session.metadata?.givingCoverageAmountCents ? Number(session.metadata.givingCoverageAmountCents) : null,
        })
        );
        if (result.outcome === "REJECTED") {
          console.error(
            JSON.stringify({ event: "giving_connect_webhook_rejected", reason: result.reason, sessionId: session.id, organizationId })
          );
          context.review("A gift was paid but not recorded");
        }
        await createAuditEvent({
          organizationId,
          action: "update",
          entityType: "stripe_webhook",
          entityId: session.id,
          metadata: { eventType: event.type, giving: true, connected: true, outcome: result.outcome },
        });
        if (result.outcome !== "REJECTED") {
          const { captureActualProcessorFee } = await import("@/lib/payments/reconciliation");
          await captureActualProcessorFee({
            accountMode: accountRow.accountMode as "test" | "live",
            stripeConnectedAccountId: connectedAccountId,
            providerPaymentIntentId:
              typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null),
            providerSessionId: session.id,
            pendingPaymentId: settledPendingPaymentId,
          });
        }
        break;
      }

      if (session.metadata?.paymentType === "public-giving" && session.payment_status === "paid") {
        const { recordPublicGivingContribution } = await import("@/lib/giving/public-giving");
        const result = await serializeOn(`gift:${organizationId}:${session.id}`, async () =>
          recordPublicGivingContribution({
          paidAt: new Date(event.created * 1000),
          organizationId,
          fundId: session.metadata?.givingFundId ?? "",
          guestName: session.metadata?.guestName || null,
          guestEmail: session.metadata?.guestEmail || null,
          anonymityMode: session.metadata?.anonymityMode || null,
          amountTotalCents: session.amount_total ?? 0,
          currency: session.currency ?? "usd",
          providerPaymentIntentId:
            typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null),
          providerSessionId: session.id,
          stripeConnectedAccountId: connectedAccountId,
          baseAmountCents: session.metadata?.givingBaseAmountCents ? Number(session.metadata.givingBaseAmountCents) : null,
          coverageAmountCents: session.metadata?.givingCoverageAmountCents ? Number(session.metadata.givingCoverageAmountCents) : null,
        })
        );
        if (result.outcome === "REJECTED") {
          console.error(
            JSON.stringify({
              event: "public_giving_connect_webhook_rejected",
              reason: result.reason,
              sessionId: session.id,
              organizationId,
            })
          );
          context.review("A public gift was paid but not recorded");
        }
        await createAuditEvent({
          organizationId,
          action: "update",
          entityType: "stripe_webhook",
          entityId: session.id,
          metadata: { eventType: event.type, publicGiving: true, connected: true, outcome: result.outcome },
        });
        if (result.outcome !== "REJECTED") {
          const { captureActualProcessorFee } = await import("@/lib/payments/reconciliation");
          await captureActualProcessorFee({
            accountMode: accountRow.accountMode as "test" | "live",
            stripeConnectedAccountId: connectedAccountId,
            providerPaymentIntentId:
              typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null),
            providerSessionId: session.id,
            pendingPaymentId: settledPendingPaymentId,
          });
        }
        break;
      }

      // Volunteer Hour Requirements & Buyout program, VH-F
      // (docs/pta-volunteer-hours.md): a family's buyout purchase.
      // Mirrors the "giving" branch's structure exactly, but never
      // re-quotes — recordVolunteerBuyoutPurchase validates the paid
      // total against the ALREADY-SNAPSHOTTED purchase row created at
      // checkout time (the rate-lock point), same rigor as giving's
      // coverage-split cross-check.
      if (session.metadata?.paymentType === "pta-volunteer-buyout" && session.payment_status === "paid") {
        const purchaseId = session.metadata?.buyoutPurchaseId;
        if (!purchaseId) {
          console.error(JSON.stringify({ event: "pta_volunteer_buyout_webhook_missing_purchase_id", sessionId: session.id, organizationId }));
          context.review("A volunteer buyout was paid without a purchase reference");
          break;
        }
        const { recordVolunteerBuyoutPurchase } = await import("@/lib/labs/pta/volunteer-hours/purchases");
        const result = await recordVolunteerBuyoutPurchase({
          organizationId,
          purchaseId,
          amountTotalCents: session.amount_total ?? 0,
          stripeConnectedAccountId: connectedAccountId,
          providerPaymentIntentId:
            typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null),
          providerSessionId: session.id,
          fromStripe: true,
          currency: session.currency,
        });
        if (result.outcome === "REJECTED") {
          console.error(
            JSON.stringify({ event: "pta_volunteer_buyout_webhook_rejected", reason: result.reason, sessionId: session.id, organizationId })
          );
          context.review("A volunteer buyout was paid but not recorded");
        }
        await createAuditEvent({
          organizationId,
          action: "update",
          entityType: "stripe_webhook",
          entityId: session.id,
          metadata: { eventType: event.type, ptaVolunteerBuyout: true, connected: true, outcome: result.outcome },
        });
        break;
      }

      // VH-G (docs/pta-volunteer-hours.md): payment against a posted
      // remaining-hours assessment charge. Same structure as the buyout
      // branch above — never re-derives the amount, only validates what
      // Stripe actually collected against the charge's own outstanding
      // balance at checkout-creation time.
      if (session.metadata?.paymentType === "pta-volunteer-assessment" && session.payment_status === "paid") {
        const chargeId = session.metadata?.assessmentChargeId;
        if (!chargeId) {
          console.error(JSON.stringify({ event: "pta_volunteer_assessment_webhook_missing_charge_id", sessionId: session.id, organizationId }));
          context.review("A volunteer assessment was paid without a charge reference");
          break;
        }
        const { recordVolunteerAssessmentPayment } = await import("@/lib/labs/pta/volunteer-hours/assessment-payments");
        const result = await recordVolunteerAssessmentPayment({
          organizationId,
          chargeId,
          amountTotalCents: session.amount_total ?? 0,
          coverageCents: settledCoverageCents,
          stripeConnectedAccountId: connectedAccountId,
          providerPaymentIntentId:
            typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null),
          providerSessionId: session.id,
          fromStripe: true,
          currency: session.currency,
        });
        if (result.outcome === "REJECTED") {
          console.error(
            JSON.stringify({ event: "pta_volunteer_assessment_webhook_rejected", reason: result.reason, sessionId: session.id, organizationId })
          );
          context.review("A volunteer assessment was paid but not recorded");
        }
        await createAuditEvent({
          organizationId,
          action: "update",
          entityType: "stripe_webhook",
          entityId: session.id,
          metadata: { eventType: event.type, ptaVolunteerAssessment: true, connected: true, outcome: result.outcome },
        });
        break;
      }

      // CONNECT-E: dues / campaign / event contributions collected via a
      // payment link. Mirrors the platform webhook's own paymentLinkId
      // branch exactly (§8 legacy coexistence — that branch stays in
      // place for anything predating this migration); this copy runs for
      // every NEW payment link checkout, which now creates its session on
      // the org's connected account.
      {
        const paymentLinkId = session.metadata?.paymentLinkId;
        const linkPaymentType = session.metadata?.paymentType || null;
        const payingMemberId = session.metadata?.memberId || null;

        if (paymentLinkId && session.payment_status === "paid") {
          const amountTotal = session.amount_total ?? 0;

          // FEE-COVER-C: validate the snapshotted base/coverage split
          // against Stripe's own amount_total — same rigor as giving.
          // Absent metadata (legacy sessions) = full amount is base.
          // Present-but-inconsistent metadata = tampering/staleness:
          // record NOTHING and log, never guess.
          const { resolveCoverageSplit } = await import("@/lib/giving/processing-cost-coverage");
          const split = resolveCoverageSplit(
            amountTotal,
            session.metadata?.linkBaseAmountCents ? Number(session.metadata.linkBaseAmountCents) : null,
            session.metadata?.linkCoverageAmountCents ? Number(session.metadata.linkCoverageAmountCents) : null
          );
          if (split.baseAmountCents === null) {
            console.error(
              JSON.stringify({ event: "payment_link_coverage_split_rejected", sessionId: session.id, organizationId, paymentLinkId })
            );
            context.review("A payment link was paid but its amounts don't add up; nothing was recorded");
            break;
          }
          const baseDollars = split.baseAmountCents / 100;
          const coverageDollars = split.coverageAmountCents / 100;
          const totalDollars = amountTotal / 100;
          if (linkPaymentType === "dues" && payingMemberId && !(await currentMemberId(organizationId, payingMemberId))) {
            context.review("Dues were paid for a member who has since been deleted; nothing was recorded");
            break;
          }

          const paidOn = await paymentDayOf(event, organizationId);
          // The payment and the link's use count are recorded together, once
          // per checkout, however often this event is processed.
          await recordOnce(`payment-link:${session.id}`, event.id, async (tx) => {
            if (linkPaymentType === "dues" && payingMemberId) {
              // Recorded by the version before recordOnce() existed.
              if (await tx.duesPayment.findFirst({ where: { organizationId, reference: session.id }, select: { id: true } })) return;
              const charge = await lockOldestOpenCharge(tx, organizationId, payingMemberId);

              const { recordDuesPayment } = await import("@/lib/dues-payments");
              // `amount` is the BASE figure — it alone settles the member's
              // DuesCharge obligation; voluntary coverage never inflates
              // what the member is credited as having paid toward dues.
              await recordDuesPayment({
                organizationId,
                memberId: payingMemberId,
                duesChargeId: charge?.id ?? null,
                amount: baseDollars,
                paymentDate: paidOn,
                method: "STRIPE",
                reference: session.id,
                providerPaymentIntentId: idOf(session.payment_intent),
                notes: `Paid by card via payment link ${paymentLinkId}`,
                stripeConnectedAccountId: connectedAccountId,
                providerAccountContext: "CONNECTED_ACCOUNT_PAYMENT",
                processingCostCoverageAmount: split.coverageAmountCents > 0 ? coverageDollars : null,
                totalChargedAmount: totalDollars,
                charge,
                overpaymentConfirmed: true,
              }, tx);
            } else {
              const { campaignId, eventId } = await currentContributionTargets(tx, organizationId, session.metadata);
              const contributorName = session.metadata?.contributorName || null;
              const contributorEmail =
                typeof session.customer_details?.email === "string" ? session.customer_details.email : null;

              // `amount` stays the BASE figure (§37: coverage is never fund/
              // campaign principal) — campaign/event progress sums `amount`.
              await tx.contribution.create({
                data: {
                  organizationId,
                  amount: baseDollars,
                  contributionDate: paidOn,
                  paymentMethod: "STRIPE",
                  source: campaignId ? "CAMPAIGN_PAGE" : eventId ? "EVENT_PAGE" : "MANUAL",
                  campaignId: campaignId || null,
                  eventId: eventId || null,
                  contributorName: contributorName || (contributorEmail ? contributorEmail : null),
                  notes: `Payment link: ${paymentLinkId}`,
                  receiptRequested: Boolean(contributorEmail),
                  stripeConnectedAccountId: connectedAccountId,
                  providerAccountContext: "CONNECTED_ACCOUNT_PAYMENT",
                  providerPaymentIntentId:
                    typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null),
                  processingCostCoverageAmount: split.coverageAmountCents > 0 ? coverageDollars : null,
                  totalChargedAmount: totalDollars,
                  pendingPaymentId: settledPendingPaymentId,
                },
              });
            }

            await tx.paymentLink.updateMany({
              where: { id: paymentLinkId, organizationId },
              data: { useCount: { increment: 1 } },
            });
          });
          await createAuditEvent({
            organizationId,
            action: "update",
            entityType: "stripe_webhook",
            entityId: session.id,
            metadata: { eventType: event.type, paymentLinkId, connected: true },
          });
          const { captureActualProcessorFee } = await import("@/lib/payments/reconciliation");
          await captureActualProcessorFee({
            accountMode: accountRow.accountMode as "test" | "live",
            stripeConnectedAccountId: connectedAccountId,
            providerPaymentIntentId:
              typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null),
            providerSessionId: session.id,
            pendingPaymentId: settledPendingPaymentId,
          });
        }
      }

      break;
    }

    // ACH (§2): the debit failed or was returned before settlement.
    // Nothing was allocated at completion, so nothing is reversed — the
    // obligation stays open and the failure is explicit on our record.
    // (Returns AFTER settlement arrive as refund events and reverse
    // through the existing auditable refund path below.)
    case "checkout.session.async_payment_failed": {
      const session = event.data.object as Stripe.Checkout.Session;
      const { markPendingFailed } = await import("@/lib/payments/pending-payments");
      await markPendingFailed(session.id, "async payment failed or returned before settlement");
      await createAuditEvent({
        organizationId,
        action: "update",
        entityType: "stripe_webhook",
        entityId: session.id,
        metadata: { eventType: event.type, connected: true, outcome: "ASYNC_PAYMENT_FAILED" },
      });
      break;
    }

    case "charge.refunded": {
      // CORE-GIVE-K / CONNECT-C (§17): the charge's payment intent locates
      // OUR contribution, scoped to both the resolved org AND the resolved
      // connected account — a refund event can only apply to a
      // contribution that was actually charged on that same account.
      //
      // The event payload's own `charge.refunds` is expand-only and comes
      // back EMPTY on our real webhook delivery (confirmed against a live
      // test-mode connected-account charge, 2026-08). Re-fetch the charge
      // (on the connected account) with an explicit expand so every
      // refund is applied under its OWN real `refund.id` instead of a
      // synthetic charge-derived fallback that can't distinguish two
      // different refunds on the same charge — the exact bug this
      // replaces. applyProviderRefund's unique constraint makes
      // re-processing already-applied refunds on every delivery a safe
      // no-op, so this is also naturally replay- and reorder-safe.
      const charge = event.data.object as Stripe.Charge;
      const paymentIntentId =
        typeof charge.payment_intent === "string" ? charge.payment_intent : (charge.payment_intent?.id ?? null);
      if (paymentIntentId) {
        const contribution = await prisma.contribution.findFirst({
          where: { organizationId, providerPaymentIntentId: paymentIntentId, stripeConnectedAccountId: connectedAccountId },
          select: { id: true },
        });
        const duesPaymentId = contribution ? null : await duesPaymentPaidBy(paymentIntentId);
        if (duesPaymentId) {
          const fullCharge = await (await accountStripe()).charges.retrieve(charge.id, { expand: ["refunds"] }, { stripeAccount: connectedAccountId });
          const { applyProviderDuesRefund } = await import("@/lib/dues-corrections");
          for (const refund of fullCharge.refunds?.data ?? []) await applyProviderDuesRefund(duesPaymentId, duesRefund(refund));
          break;
        }
        if (!contribution) {
          // A volunteer payment refunded in Stripe itself, not through
          // Unestra: its officers are told if more went back than is recorded.
          const { flagMoneyReturned } = await import("@/lib/labs/pta/volunteer-hours/payment-review");
          await flagMoneyReturned({
            organizationId,
            stripeConnectedAccountId: connectedAccountId,
            providerPaymentIntentId: paymentIntentId,
            returnedCents: charge.amount_refunded,
          });
        }
        const known = contribution ? null : await purposeOfCharge(charge, paymentIntentId, accountRow);
        if (known) {
          if (known.expected) {
            waitForRelatedEvent(context, known.purpose === "dues" ? "Refunded dues haven't been recorded" : "A refunded payment hasn't been recorded");
          } else {
            context.review("A payment was refunded in Stripe; our record of it must be corrected by hand");
          }
        }
        if (contribution) {
          // `stripe` (used above only for the mode-agnostic signature
          // check) is the platform's fixed-mode key — wrong for a real
          // API call against a connected account that may itself be in
          // Stripe test mode. Use the account's OWN recorded mode instead.
          const { getStripeForMode } = await import("@/lib/payments/stripe-connect");
          const modeStripe = await getStripeForMode((accountRow.accountMode as "test" | "live") ?? "live");
          const fullCharge = await modeStripe.charges.retrieve(charge.id, { expand: ["refunds"] }, { stripeAccount: connectedAccountId });
          const { applyProviderRefund } = await import("@/lib/giving/refunds");
          for (const refund of fullCharge.refunds?.data ?? []) {
            await applyProviderRefund({
              organizationId,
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
        }
      }
      break;
    }

    case "charge.dispute.created":
    case "charge.dispute.closed": {
      const dispute = event.data.object as Stripe.Dispute;
      const paymentIntentId =
        typeof dispute.payment_intent === "string" ? dispute.payment_intent : (dispute.payment_intent?.id ?? null);
      if (paymentIntentId) {
        const contribution = await prisma.contribution.findFirst({
          where: { organizationId, providerPaymentIntentId: paymentIntentId, stripeConnectedAccountId: connectedAccountId },
          select: { id: true },
        });
        if (contribution) {
          const { applyDisputeStatus } = await import("@/lib/giving/refunds");
          await applyDisputeStatus({ organizationId, providerPaymentIntentId: paymentIntentId, disputeStatus: dispute.status ?? "unknown", at: event.created ? new Date(event.created * 1000) : null });
          break;
        }
        const duesPaymentId = await duesPaymentPaidBy(paymentIntentId);
        if (duesPaymentId) {
          const { applyProviderDuesDispute } = await import("@/lib/dues-corrections");
          await applyProviderDuesDispute(duesPaymentId, duesDispute(event, dispute));
        } else {
          // The notice can overtake the one that records the payment. Handing it
          // to a person at once would leave the money looking undisputed.
          const chargeId = idOf(dispute.charge);
          const charge = chargeId ? await (await accountStripe()).charges.retrieve(chargeId, {}, { stripeAccount: connectedAccountId }) : null;
          const known = charge ? await purposeOfCharge(charge, paymentIntentId, accountRow) : null;
          if (known?.expected) {
            waitForRelatedEvent(context, "A disputed payment hasn't been recorded");
          } else {
            context.review("A disputed payment doesn't match any gift we have recorded");
          }
          if (event.type === "charge.dispute.created") {
            const { flagMoneyReturned } = await import("@/lib/labs/pta/volunteer-hours/payment-review");
            await flagMoneyReturned({
              organizationId,
              stripeConnectedAccountId: connectedAccountId,
              providerPaymentIntentId: paymentIntentId,
              returnedCents: dispute.amount,
              disputeId: dispute.id,
            });
          }
        }
      } else {
        context.review("A disputed payment has no payment number, so it can't be matched");
      }
      break;
    }

    // How a refund ended: a gift refund that was pending, or one that Stripe
    // accepted and the bank later refused. For a volunteer buyout the family
    // then has neither the money nor the hours.
    case "refund.updated":
    // Newer than the installed Stripe library's list of events.
    case "refund.failed" as "refund.updated": {
      const refund = event.data.object as Stripe.Refund;
      if (refund.status === "failed" || refund.status === "canceled") {
        const { flagRefundFailed } = await import("@/lib/labs/pta/volunteer-hours/payment-review");
        await flagRefundFailed({ organizationId, refundId: refund.id, cents: refund.amount });
      }
      const paymentIntentId =
        typeof refund.payment_intent === "string" ? refund.payment_intent : (refund.payment_intent?.id ?? null);
      if (paymentIntentId) {
        const contribution = await prisma.contribution.findFirst({
          where: { organizationId, providerPaymentIntentId: paymentIntentId, stripeConnectedAccountId: connectedAccountId },
          select: { id: true },
        });
        if (contribution) {
          const { applyProviderRefund } = await import("@/lib/giving/refunds");
          await applyProviderRefund({
            organizationId,
            providerPaymentIntentId: paymentIntentId,
            providerRefundId: refund.id,
            amountRefundedCents: refund.amount,
            status: refund.status ?? "unknown",
            source: "refund.updated",
            refundKey: refund.metadata?.refundKey,
            failureReason: refund.failure_reason,
            refundedAt: refund.created ? new Date(refund.created * 1000) : null,
          });
        } else {
          const duesPaymentId = await duesPaymentPaidBy(paymentIntentId);
          if (duesPaymentId) {
            const { applyProviderDuesRefund } = await import("@/lib/dues-corrections");
            await applyProviderDuesRefund(duesPaymentId, duesRefund(refund));
          }
        }
      }
      break;
    }

    case "customer.subscription.created":
    case "customer.subscription.updated": {
      // CONNECT-D: subscriptions on connected accounts are giving-recurring
      // by construction today (SaaS billing never runs on a connected
      // account) — the metadata check guards against future connected
      // subscription types added in later CONNECT letters.
      const sub = event.data.object as Stripe.Subscription;
      if (sub.metadata?.paymentType === "giving-recurring") {
        const { syncScheduleFromSubscription } = await import("@/lib/giving/recurring");
        const synced = await syncScheduleFromSubscription({
          providerSubscriptionId: sub.id,
          providerStatus: sub.status,
          cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
          deleted: false,
          // Fault 4: a gift whose set-up notice was lost is linked here. The
          // organization and account are the verified ones, never metadata.
          setup: {
            scheduleId: sub.metadata.scheduleId,
            organizationId,
            providerCustomerId: typeof sub.customer === "string" ? sub.customer : (sub.customer?.id ?? null),
            stripeConnectedAccountId: connectedAccountId,
          },
        }, eventAccount);
        if (synced === "OTHER_ACCOUNT") context.review("A recurring gift of another organization or account was named");
      }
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
        }, eventAccount);
        if (synced === "OTHER_ACCOUNT") context.review("A recurring gift of another organization or account was named");
        if (synced === "NOT_GIVING") waitForRelatedEvent(context, "A recurring gift's checkout hasn't been recorded yet");
      }
      break;
    }

    case "invoice.payment_failed": {
      const invoice = event.data.object as Stripe.Invoice;
      const subId = invoiceSubscriptionId(invoice);
      if (subId) {
        // CONNECT-D (§16): failed voluntary giving is a schedule status,
        // NEVER a debt.
        const { markRecurringInvoiceFailed } = await import("@/lib/giving/recurring");
        const marked = await markRecurringInvoiceFailed({
          providerSubscriptionId: subId,
          providerInvoiceId: invoice.id,
          requiresAction: invoice.status === "open" && Boolean((invoice as { payment_intent?: unknown }).payment_intent),
        }, eventAccount);
        if (marked === "OTHER_ACCOUNT") context.review("A recurring gift of another organization or account was named");
        if (marked === "NOT_GIVING" && (await invoiceIsOurs(invoice, subId, accountRow))) waitForRelatedEvent(context, "A recurring gift's checkout hasn't been recorded yet");
      }
      break;
    }

    case "invoice.paid": {
      const invoice = event.data.object as Stripe.Invoice;
      const subId = invoiceSubscriptionId(invoice);
      if (!subId && invoice.billing_reason?.startsWith("subscription")) {
        console.error(
          JSON.stringify({ event: "giving_recurring_invoice_missing_subscription_id", stripeInvoiceId: invoice.id })
        );
        context.review("A recurring invoice has no subscription reference");
      }
      if (subId) {
        const { recordRecurringInvoicePaid } = await import("@/lib/giving/recurring");
        const record = () =>
          serializeOn(`recurring-invoice:${invoice.id}`, async () =>
            recordRecurringInvoicePaid({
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
            }, eventAccount)
          );
        let result = await record();
        // The first payment and the checkout that set it up are announced within
        // the same second, in either order. A short wait here spares the
        // organization the minutes or the hour until Stripe repeats the notice.
        const ours = result.outcome === "NOT_GIVING" && (await invoiceIsOurs(invoice, subId, accountRow));
        const mostWaits = Date.now() - event.created * 1000 < 60_000 ? SETUP_WAITS : 0;
        for (let waits = 0; ours && result.outcome === "NOT_GIVING" && waits < mostWaits; waits += 1) {
          await new Promise((resolve) => setTimeout(resolve, SETUP_WAIT_MS));
          result = await record();
        }
        if (result.outcome === "REJECTED") {
          console.error(JSON.stringify({ event: "giving_recurring_invoice_connect_webhook_rejected", stripeInvoiceId: invoice.id }));
          context.review("A recurring gift was paid but not recorded");
        }
        if (ours && result.outcome === "NOT_GIVING") waitForRelatedEvent(context, "A recurring gift's checkout hasn't been recorded yet");
      }
      break;
    }

    default:
      break;
  }
}
