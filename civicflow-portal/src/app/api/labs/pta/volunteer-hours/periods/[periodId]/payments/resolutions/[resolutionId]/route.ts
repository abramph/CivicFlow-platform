import { withApiErrorHandling } from "@/lib/api-route";
import { requireVolunteerHoursAuditAccess } from "@/lib/labs/pta/volunteer-hours/guard";
import { decidePaymentResolution } from "@/lib/labs/pta/volunteer-hours/payment-recovery";
import { requireRateLimit } from "@/lib/rate-limit";
import { parseJsonBody, z } from "@/lib/validation";

const bodySchema = z.object({
  decision: z.enum(["APPROVE", "REJECT", "CANCEL"]),
  notes: z.string().max(2000).nullable().optional(),
});

/** A second officer approves or rejects an answer Stripe can't confirm, or the
 * officer who gave it cancels it. The two-person rule is enforced in
 * decidePaymentResolution. Works when buyouts are switched off. */
export async function POST(request: Request, { params }: { params: Promise<{ periodId: string; resolutionId: string }> }) {
  return withApiErrorHandling(async () => {
    const limited = await requireRateLimit({ scope: "api:pta:volunteer-payments:settle", request, limit: 20, windowMs: 60_000 });
    if (limited) return limited;
    const { organizationId, session } = await requireVolunteerHoursAuditAccess("pta:volunteer-payments:refund");
    const { resolutionId } = await params;
    const input = await parseJsonBody(request, bodySchema);
    const data = await decidePaymentResolution(organizationId, resolutionId, input.decision, input.notes ?? null, { userId: session.userId, userEmail: session.userEmail });
    return Response.json({ ok: true, data });
  });
}
