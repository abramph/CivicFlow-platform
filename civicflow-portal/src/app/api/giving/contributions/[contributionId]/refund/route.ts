import { withApiErrorHandling } from "@/lib/api-route";
import { requirePermission } from "@/lib/auth-guards";
import { issueRefund, recordOfflineRefund } from "@/lib/giving/refunds";
import { isDay } from "@/lib/calendar-dates";
import { parseJsonBody, z } from "@/lib/validation";

const postSchema = z.object({
  amount: z.number().positive().max(1_000_000).nullable().optional(),
  reason: z.string().min(1).max(500),
  /** One per intended refund; repeating it never sends a second one. */
  requestKey: z.string().min(8).max(100).nullable().optional(),
  /** Records money already paid back in cash or by check; nothing is sent to Stripe. */
  offline: z.object({ refundedOn: z.string().refine(isDay, "Enter a valid date.") }).optional(),
});

/** CORE-GIVE-K (§34) — issue a provider refund. contributions:refund is its
 * own capability (§111.9); the row is marked only from provider truth. */
export async function POST(request: Request, { params }: { params: Promise<{ contributionId: string }> }) {
  return withApiErrorHandling(async () => {
    const { contributionId } = await params;
    const { organizationId, session } = await requirePermission("contributions:refund", "throw");
    const input = await parseJsonBody(request, postSchema);
    if (input.offline) {
      if (!input.requestKey) return Response.json({ ok: false, error: "A request key is required." }, { status: 400 });
      const data = await recordOfflineRefund({
        organizationId, contributionId, amount: input.amount, reason: input.reason, refundedOn: input.offline.refundedOn, requestKey: input.requestKey,
        actorUserId: session.userId, actorEmail: session.userEmail,
      });
      return Response.json({ ok: true, data });
    }
    const result = await issueRefund({
      organizationId,
      contributionId,
      amount: input.amount ?? null,
      reason: input.reason,
      requestKey: input.requestKey ?? null,
      actorUserId: session.userId,
      actorEmail: session.userEmail,
    });
    return Response.json({ ok: true, data: result });
  });
}
