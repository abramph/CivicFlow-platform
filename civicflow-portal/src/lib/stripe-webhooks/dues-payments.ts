import type Stripe from "stripe";
import { storedDayOf } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { prisma } from "@/lib/prisma";

/** The day money arrived, on the organization's clock: when Stripe says so,
 *  not when the event was processed or tried again. */
export async function paymentDayOf(event: Stripe.Event, organizationId: string): Promise<Date> {
  return storedDayOf(event.created ? new Date(event.created * 1000) : new Date(), await getOrganizationTimeZone(organizationId));
}

/**
 * The dues payment a card charge paid. Payments recorded before we kept
 * Stripe's payment id hold only their checkout's, so that is asked for once.
 */
export async function duesPaymentOfIntent(input: {
  /** Null for the platform's own Stripe account, which took dues before organizations had theirs. */
  account: { organizationId: string; stripeAccountId: string } | null;
  paymentIntentId: string;
  stripe: () => Promise<Stripe>;
}): Promise<string | null> {
  const { account } = input;
  const mine = account
    ? { organizationId: account.organizationId, OR: [{ stripeConnectedAccountId: account.stripeAccountId }, { stripeConnectedAccountId: null }] }
    : { stripeConnectedAccountId: null };
  const known = await prisma.duesPayment.findFirst({ where: { ...mine, providerPaymentIntentId: input.paymentIntentId }, select: { id: true } });
  if (known) return known.id;
  const older = await prisma.duesPayment.findFirst({ where: { ...mine, method: "STRIPE", providerPaymentIntentId: null, reference: { startsWith: "cs_" } }, select: { id: true } });
  if (!older) return null;
  const sessions = await (await input.stripe()).checkout.sessions.list(
    { payment_intent: input.paymentIntentId, limit: 1 },
    account ? { stripeAccount: account.stripeAccountId } : undefined
  );
  const sessionId = sessions.data[0]?.id;
  const payment = sessionId ? await prisma.duesPayment.findFirst({ where: { ...mine, reference: sessionId }, select: { id: true } }) : null;
  if (!payment) return null;
  await prisma.duesPayment.updateMany({ where: { id: payment.id, providerPaymentIntentId: null }, data: { providerPaymentIntentId: input.paymentIntentId } });
  return payment.id;
}

/** A Stripe refund as dues-corrections.ts takes it. */
export const duesRefund = (refund: Stripe.Refund) => ({
  id: refund.id,
  amountCents: refund.amount,
  status: refund.status ?? "unknown",
  failureReason: refund.failure_reason,
  at: refund.created ? new Date(refund.created * 1000) : new Date(),
});

export const duesDispute = (event: Stripe.Event, dispute: Stripe.Dispute) => ({
  id: dispute.id,
  amountCents: dispute.amount,
  status: dispute.status ?? "unknown",
  at: event.created ? new Date(event.created * 1000) : new Date(),
});
