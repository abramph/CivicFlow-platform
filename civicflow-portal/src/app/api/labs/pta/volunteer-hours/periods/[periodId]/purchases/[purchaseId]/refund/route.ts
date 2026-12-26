import { withApiErrorHandling } from "@/lib/api-route";
import { refundPurchasedHours } from "@/lib/labs/pta/volunteer-hours/corrections";
import { requireVolunteerHoursAuditAccess } from "@/lib/labs/pta/volunteer-hours/guard";
import { requireRateLimit } from "@/lib/rate-limit";
import { parseJsonBody, z } from "@/lib/validation";

const bodySchema = z.object({
  refundMinutes: z.number().int().min(1).max(100_000),
  refundAmountCents: z.number().int().min(1).max(10_000_000),
  refundedSoFarCents: z.number().int().min(0).max(10_000_000),
  reason: z.string().min(1).max(2000),
});

/** Works even when buyouts are switched off: money already taken must stay refundable. */
export async function POST(request: Request, { params }: { params: Promise<{ purchaseId: string }> }) {
  return withApiErrorHandling(async () => {
    const limited = await requireRateLimit({ scope: "api:pta:volunteer-payments:refund", request, limit: 20, windowMs: 60_000 });
    if (limited) return limited;
    const { organizationId, session } = await requireVolunteerHoursAuditAccess("pta:volunteer-payments:refund");
    const { purchaseId } = await params;
    const input = await parseJsonBody(request, bodySchema);
    const result = await refundPurchasedHours(organizationId, purchaseId, input, { userId: session.userId, userEmail: session.userEmail });
    return Response.json({ ok: true, data: result });
  });
}
