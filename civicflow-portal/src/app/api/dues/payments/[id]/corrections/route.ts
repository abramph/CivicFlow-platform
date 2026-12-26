import { withApiErrorHandling } from "@/lib/api-route";
import { requirePermission } from "@/lib/auth-guards";
import { correctDuesPayment, correctDuesPaymentSchema } from "@/lib/dues-corrections";
import { requireRateLimit } from "@/lib/rate-limit";
import { parseJsonBody } from "@/lib/validation";

/** Reverses or refunds a dues payment, in full or in part. The payment itself is never changed. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiErrorHandling(async () => {
    const rateLimited = await requireRateLimit({ scope: "api:dues:write", request, limit: 50, windowMs: 60_000 });
    if (rateLimited) return rateLimited;
    const { session, organizationId, role } = await requirePermission("dues:write", "throw");
    const { id } = await params;
    const input = await parseJsonBody(request, correctDuesPaymentSchema);
    const { correction, repeated } = await correctDuesPayment(organizationId, { userId: session.userId, userEmail: session.userEmail, role }, id, input);
    return Response.json({ ok: true, data: correction }, { status: repeated ? 200 : 201 });
  });
}
