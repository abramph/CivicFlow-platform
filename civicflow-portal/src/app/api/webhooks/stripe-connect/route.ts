import { readText } from "@/lib/uploads/bounded-body";
import Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { getServerEnv } from "@/lib/env";
import { getStripe } from "@/lib/stripe";
import { requireRateLimit } from "@/lib/rate-limit";
import { processConnectEvent } from "@/lib/stripe-webhooks/connect-events";
import { handleStripeEvent, keepForReview, stripeEventResponse } from "@/lib/stripe-webhooks/ledger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * CONNECT-C (docs/stripe-connect-architecture.md §4/§20) — events on
 * CONNECTED accounts only (direct-charge Giving/public Giving). Separate
 * from /api/webhooks/stripe (platform SaaS + legacy payment links), which
 * is subscribed to "Events on your account" only and will never receive
 * these. THE RULES:
 *  - `event.account` is the PRIMARY tenant signal, resolved against our own
 *    OrganizationStripeAccount row — never trusted from session metadata
 *    alone (§20);
 *  - metadata.organizationId, when present, must AGREE with the
 *    account-resolved org; a mismatch is rejected and logged, nothing is
 *    recorded;
 *  - idempotency reuses the same StripeWebhookEvent table as the platform
 *    webhook — Stripe event ids are globally unique regardless of which
 *    account produced them.
 */
export async function POST(request: Request) {
  const rateLimited = await requireRateLimit({
    scope: "api:webhooks:stripe-connect",
    request,
    limit: 120,
    windowMs: 60_000,
  });
  if (rateLimited) return rateLimited;

  const env = getServerEnv();
  if (!env.STRIPE_CONNECT_WEBHOOK_SECRET) {
    return Response.json({ ok: false, error: "Connected-account webhooks are not configured" }, { status: 501 });
  }
  const signature = request.headers.get("stripe-signature");
  if (!signature) {
    return Response.json({ ok: false, error: "Missing Stripe signature" }, { status: 400 });
  }

  const rawBody = await readText(request);

  // Signature verification is pure HMAC over (body, secret) — it needs a
  // Stripe client only as a vehicle for `.webhooks`, not for its API key.
  // We don't yet know which connected account (or mode) produced this event,
  // so there's nothing else that could select a different client here.
  const stripe = getStripe();
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, env.STRIPE_CONNECT_WEBHOOK_SECRET);
  } catch (err) {
    // CONNECT-G: this used to fail SILENTLY — a stale secret produced a
    // steady stream of 400s with no trace anywhere. Never log the body or
    // signature header (may embed sensitive payload fragments); the error
    // message from Stripe's SDK is safe (verification-failure reason only).
    console.error(
      JSON.stringify({
        event: "stripe_connect_webhook_signature_invalid",
        message: err instanceof Error ? err.message : String(err),
      })
    );
    return Response.json({ ok: false, error: "Invalid Stripe signature" }, { status: 400 });
  }

  const connectedAccountId = event.account ?? null;
  if (!connectedAccountId) {
    console.error(JSON.stringify({ event: "stripe_connect_webhook_missing_account", stripeEventId: event.id, stripeEventType: event.type }));
    return Response.json({ ok: false, error: "Missing connected account context" }, { status: 400 });
  }

  const accountRow = await prisma.organizationStripeAccount.findUnique({ where: { stripeAccountId: connectedAccountId } });
  if (!accountRow) {
    console.error(JSON.stringify({ event: "stripe_connect_webhook_unknown_account", stripeAccountId: connectedAccountId, stripeEventId: event.id }));
    // Signed by Stripe, so real: kept for a person rather than refused and lost.
    // Nothing is recorded for any organization.
    return stripeEventResponse(await keepForReview(event, "connect", "The Stripe account isn't connected to any organization we know; nothing was recorded"));
  }

  const result = await handleStripeEvent(event, "connect", (context) => processConnectEvent(context, accountRow), { organizationId: accountRow.organizationId });
  return stripeEventResponse(result);
}
