import { withApiErrorHandling } from "@/lib/api-route";
import { requirePermission } from "@/lib/auth-guards";
import { spendDuesCredit } from "@/lib/dues-corrections";
import { requireRateLimit } from "@/lib/rate-limit";
import { parseJsonBody, z } from "@/lib/validation";

const bodySchema = z.object({ duesChargeId: z.string().min(1).nullable().optional() });

/** Uses a member's (or household's) dues credit for open charges. */
export async function POST(request: Request, { params }: { params: Promise<{ memberId: string }> }) {
  return withApiErrorHandling(async () => {
    const rateLimited = await requireRateLimit({ scope: "api:dues:write", request, limit: 50, windowMs: 60_000 });
    if (rateLimited) return rateLimited;
    const { session, organizationId, role } = await requirePermission("dues:write", "throw");
    const { memberId } = await params;
    const { duesChargeId } = await parseJsonBody(request, bodySchema);
    const result = await spendDuesCredit(organizationId, { userId: session.userId, userEmail: session.userEmail, role }, memberId, duesChargeId ?? null);
    return Response.json({ ok: true, data: { appliedCents: result.applied } });
  });
}
