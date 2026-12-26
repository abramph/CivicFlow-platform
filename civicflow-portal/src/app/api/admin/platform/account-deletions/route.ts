import { withApiErrorHandling } from "@/lib/api-route";
import { requireSuperAdmin } from "@/lib/auth-guards";
import { requireRateLimit } from "@/lib/rate-limit";
import { parseJsonBody, z } from "@/lib/validation";
import { resolveDeletionReview } from "@/lib/account-deletion-review";

const bodySchema = z.object({ action: z.literal("resolve"), id: z.string().min(1).max(64), note: z.string().min(10).max(1000) });

/**
 * POST: record how a held account deletion was dealt with. Needs an
 * explanation; changes no gift and deletes no account (the person confirms
 * again, which re-checks every gift at Stripe). Platform super-administrators
 * only; audited.
 */
export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const limited = await requireRateLimit({ scope: "api:admin:account-deletions", request, limit: 30, windowMs: 60_000 });
    if (limited) return limited;
    const { session } = await requireSuperAdmin("throw");
    const body = await parseJsonBody(request, bodySchema);
    try {
      await resolveDeletionReview({ reviewId: body.id, actorUserId: session.userId, note: body.note });
      return Response.json({ ok: true });
    } catch (error) {
      return Response.json({ ok: false, error: error instanceof Error ? error.message : "Not changed." }, { status: 409 });
    }
  });
}
