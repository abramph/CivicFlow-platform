import { readText } from "@/lib/uploads/bounded-body";
import Stripe from "stripe";
import { getServerEnv } from "@/lib/env";
import { requireRateLimit } from "@/lib/rate-limit";
import { handleStripeEvent, stripeEventResponse } from "@/lib/stripe-webhooks/ledger";
import { processPlatformEvent } from "@/lib/stripe-webhooks/platform-events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function getStripeClient() {
  const env = getServerEnv();
  return new Stripe(env.STRIPE_SECRET_KEY, { apiVersion: "2024-06-20" });
}

export async function POST(request: Request) {
  const rateLimited = await requireRateLimit({
    scope: "api:webhooks:stripe",
    request,
    limit: 120,
    windowMs: 60_000,
  });
  if (rateLimited) return rateLimited;

  const env = getServerEnv();
  const stripe = getStripeClient();
  const signature = request.headers.get("stripe-signature");

  if (!signature) {
    return Response.json({ ok: false, error: "Missing Stripe signature" }, { status: 400 });
  }

  const rawBody = await readText(request);

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    // CONNECT-G: this used to fail SILENTLY — a stale secret produced a
    // steady stream of 400s with no trace anywhere. Never log the body or
    // signature header (may embed sensitive payload fragments); the error
    // message from Stripe's SDK is safe (verification-failure reason only).
    console.error(
      JSON.stringify({
        event: "stripe_webhook_signature_invalid",
        message: err instanceof Error ? err.message : String(err),
      })
    );
    return Response.json({ ok: false, error: "Invalid Stripe signature" }, { status: 400 });
  }

  const result = await handleStripeEvent(event, "platform", (context) => processPlatformEvent(context, stripe));
  return stripeEventResponse(result);
}
