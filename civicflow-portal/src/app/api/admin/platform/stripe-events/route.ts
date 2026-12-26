import { withApiErrorHandling } from "@/lib/api-route";
import { requireSuperAdmin } from "@/lib/auth-guards";
import { requireRateLimit } from "@/lib/rate-limit";
import { parseJsonBody, z } from "@/lib/validation";
import { getStripeEventSummary, listStripeEvents, resolveStripeEvent, retryStripeEventNow, StripeEventReviewError } from "@/lib/stripe-webhooks/review";

const filters = ["open", "failed", "needs_review", "stuck", "resolved"] as const;

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("retry"), id: z.string().min(1).max(64) }),
  z.object({ action: z.literal("resolve"), id: z.string().min(1).max(64), note: z.string().min(10).max(1000) }),
]);

/** GET: Stripe events that need a person. Platform super-administrators only. */
export async function GET(request: Request) {
  return withApiErrorHandling(async () => {
    await requireSuperAdmin("throw");
    const url = new URL(request.url);
    const filter = (filters as readonly string[]).includes(url.searchParams.get("filter") ?? "") ? (url.searchParams.get("filter") as (typeof filters)[number]) : "open";
    const page = Math.max(1, Math.min(1000, Number(url.searchParams.get("page")) || 1));
    const [summary, list] = await Promise.all([getStripeEventSummary(), listStripeEvents(filter, page)]);
    return Response.json({ ok: true, summary, ...list });
  });
}

/**
 * POST: try one event again now (reads it afresh from Stripe and runs the
 * same repeatable handler as the webhook), or record that it has been dealt
 * with. Changes nothing at Stripe. Platform super-administrators only; every
 * call is audited.
 */
export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const limited = await requireRateLimit({ scope: "api:admin:stripe-events", request, limit: 30, windowMs: 60_000 });
    if (limited) return limited;
    const { session } = await requireSuperAdmin("throw");
    const body = await parseJsonBody(request, bodySchema);
    const actor = { userId: session.userId, email: session.userEmail };
    try {
      if (body.action === "retry") return Response.json({ ok: true, ...(await retryStripeEventNow(body.id, actor)) });
      return Response.json(await resolveStripeEvent(body.id, actor, body.note));
    } catch (error) {
      if (error instanceof StripeEventReviewError) return Response.json({ ok: false, error: error.message }, { status: error.status });
      throw error;
    }
  });
}
