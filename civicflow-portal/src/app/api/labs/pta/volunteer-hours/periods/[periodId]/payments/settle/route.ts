import { withApiErrorHandling } from "@/lib/api-route";
import { requireVolunteerHoursAuditAccess } from "@/lib/labs/pta/volunteer-hours/guard";
import { settlePayment } from "@/lib/labs/pta/volunteer-hours/payment-recovery";
import { requireRateLimit } from "@/lib/rate-limit";
import { parseJsonBody, z } from "@/lib/validation";

const bodySchema = z.object({
  kind: z.enum(["purchase", "charge"]),
  id: z.string().min(1).max(100),
  outcome: z.enum(["PAID", "NOT_PAID"]),
  evidence: z.string().min(10).max(2000),
  stripePaymentId: z.string().max(100).nullable().optional(),
  /** Why the answer is right, for the second officer. Needed when Stripe can't be asked. */
  explanation: z.string().max(2000).nullable().optional(),
});

/** An officer settles an online payment that can't be confirmed. Works even
 * when buyouts are switched off: an unfinished payment must not be stranded. */
export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const limited = await requireRateLimit({ scope: "api:pta:volunteer-payments:settle", request, limit: 20, windowMs: 60_000 });
    if (limited) return limited;
    const { organizationId, session } = await requireVolunteerHoursAuditAccess("pta:volunteer-payments:refund");
    const input = await parseJsonBody(request, bodySchema);
    const data = await settlePayment(organizationId, input, { userId: session.userId, userEmail: session.userEmail });
    return Response.json({ ok: true, data });
  });
}
