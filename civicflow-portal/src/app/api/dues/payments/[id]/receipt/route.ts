import { withApiErrorHandling } from "@/lib/api-route";
import { requirePermission } from "@/lib/auth-guards";
import { issueDuesReceipt, sendDuesReceipt } from "@/lib/dues-receipts";
import { requireRateLimit } from "@/lib/rate-limit";
import { parseJsonBody, z } from "@/lib/validation";

const bodySchema = z.object({ send: z.boolean().optional() });

/** Makes the payment's receipt if it has none, and e-mails it when asked. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiErrorHandling(async () => {
    const rateLimited = await requireRateLimit({ scope: "api:dues:write", request, limit: 50, windowMs: 60_000 });
    if (rateLimited) return rateLimited;
    const { session, organizationId } = await requirePermission("dues:write", "throw");
    const { id } = await params;
    const { send } = await parseJsonBody(request, bodySchema);
    const actor = { userId: session.userId, userEmail: session.userEmail };
    const receipt = await issueDuesReceipt(organizationId, actor, id);
    const delivery = send ? await sendDuesReceipt(organizationId, actor, receipt.id) : null;
    return Response.json({ ok: true, data: { receiptNumber: receipt.receiptNumber, sent: delivery?.sent ?? false, message: delivery?.message ?? "The receipt is ready to print." } });
  });
}
