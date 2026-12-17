import type Stripe from "stripe";
import { getStripeForMode } from "@/lib/payments/stripe-connect";
import { prisma } from "@/lib/prisma";
import { PtaError } from "../errors";

/** A request that has made a record but not yet heard from Stripe may still be running. */
const STARTING_MS = 2 * 60_000;

/** Stripe's shortest allowed life is 30 minutes. */
export const paymentPageExpiry = () => Math.floor(Date.now() / 1000) + 60 * 60;

export type PaymentPage =
  | { state: "open"; url: string | null }
  | { state: "paid"; session: Stripe.Checkout.Session }
  | { state: "processing" }
  | { state: "closed" };

export const tryAgain = (message: string) => new PtaError("PTA_VOLUNTEER_CHECKOUT_IN_PROGRESS", message);

/** The organization disconnected or closed this Stripe account, so Stripe no longer tells us anything about it. */
export class StripeAccountLost extends PtaError {
  constructor() {
    super(
      "PTA_VOLUNTEER_CHECKOUT_IN_PROGRESS",
      "An earlier payment can't be checked because the Stripe account it used is no longer connected. An officer needs to review it before another payment is made."
    );
  }
}

export function isAccountLost(error: unknown) {
  const e = error as { type?: string; code?: string } | null;
  return e?.type === "StripePermissionError" || e?.code === "account_invalid";
}

export const isStarting = (createdAt: Date | null | undefined) =>
  Boolean(createdAt) && Date.now() - createdAt!.getTime() < STARTING_MS;

export async function stripeForAccount(stripeAccountId: string) {
  const account = await prisma.organizationStripeAccount.findUnique({ where: { stripeAccountId }, select: { accountMode: true } });
  return getStripeForMode((account?.accountMode as "test" | "live") ?? "live");
}

/**
 * What became of a payment page. Throws when Stripe can't say: guessing
 * "closed" here would let a family pay twice.
 */
export async function readPaymentPage(stripe: Stripe, stripeAccount: string, sessionId: string): Promise<PaymentPage> {
  let session: Stripe.Checkout.Session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId, {}, { stripeAccount });
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "resource_missing") return { state: "closed" };
    if (isAccountLost(error)) throw new StripeAccountLost();
    throw tryAgain("We couldn't check the earlier payment page. Please try again in a moment.");
  }
  if (session.status === "open") return { state: "open", url: session.url };
  if (session.status !== "complete") return { state: "closed" };
  if (session.payment_status === "paid") return { state: "paid", session };
  if (session.payment_status !== "unpaid") return { state: "closed" };
  // A bank debit takes days, and may have failed since. Ask Stripe too, in
  // case its message about that never arrived.
  const { payment_intent: intent } = await stripe.checkout.sessions
    .retrieve(sessionId, { expand: ["payment_intent"] }, { stripeAccount })
    .catch(() => session);
  if (intent && typeof intent === "object" && (intent.status === "requires_payment_method" || intent.status === "canceled")) {
    return { state: "closed" };
  }
  const record = await prisma.pendingPayment.findUnique({ where: { stripeSessionId: sessionId }, select: { status: true } });
  return { state: record?.status === "FAILED" ? "closed" : "processing" };
}

/** Closes a payment page so that it can't be paid any more, unless it already was. */
export async function closePaymentPage(
  stripe: Stripe,
  stripeAccount: string,
  sessionId: string
): Promise<Exclude<PaymentPage, { state: "open" }>> {
  const page = await readPaymentPage(stripe, stripeAccount, sessionId);
  if (page.state !== "open") return page;
  try {
    await stripe.checkout.sessions.expire(sessionId, {}, { stripeAccount });
    return { state: "closed" };
  } catch {
    // Usually: it was paid a moment ago.
    const now = await readPaymentPage(stripe, stripeAccount, sessionId);
    if (now.state === "open") throw tryAgain("We couldn't close the earlier payment page. Please try again in a moment.");
    return now;
  }
}

export function paidAmounts(session: Stripe.Checkout.Session) {
  return {
    amountTotalCents: session.amount_total ?? 0,
    providerPaymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null),
    providerSessionId: session.id,
    currency: session.currency,
  };
}
