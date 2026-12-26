import { withApiErrorHandling } from "@/lib/api-route";
import { requireVolunteerHoursAuditAccess } from "@/lib/labs/pta/volunteer-hours/guard";
import { settleRefund } from "@/lib/labs/pta/volunteer-hours/payment-recovery";
import { requireRateLimit } from "@/lib/rate-limit";
import { parseJsonBody, z } from "@/lib/validation";

const bodySchema = z.object({
  purchaseId: z.string().min(1).max(100),
  outcome: z.enum(["SENT", "NOT_SENT", "FAILED"]),
  evidence: z.string().min(10).max(2000),
  stripeRefundId: z.string().max(100).nullable().optional(),
  refundMinutes: z.number().int().min(1).max(100_000).optional(),
  refundAmountCents: z.number().int().min(1).max(10_000_000).optional(),
  /** Why the answer is right, for the second officer. Needed when Stripe can't be asked. */
  explanation: z.string().max(2000).nullable().optional(),
});

/** An officer finishes or cancels a refund that stopped halfway, or records
 * one that was made in Stripe itself. Never sends money. */
export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const limited = await requireRateLimit({ scope: "api:pta:volunteer-payments:settle", request, limit: 20, windowMs: 60_000 });
    if (limited) return limited;
    const { organizationId, session } = await requireVolunteerHoursAuditAccess("pta:volunteer-payments:refund");
    const input = await parseJsonBody(request, bodySchema);
    const data = await settleRefund(organizationId, input, { userId: session.userId, userEmail: session.userEmail });
    return Response.json({ ok: true, data });
  });
}
