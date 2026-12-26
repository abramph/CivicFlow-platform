import { withApiErrorHandling } from "@/lib/api-route";
import { requirePermission } from "@/lib/auth-guards";
import { cancelRecurringGift } from "@/lib/giving/recurring-cancellation";
import { requireRateLimit } from "@/lib/rate-limit";

/** Staff stop a donor's recurring gift. Works without an active Unestra plan:
 * a lapsed plan must not keep donors' cards being charged. */
export async function POST(request: Request, { params }: { params: Promise<{ scheduleId: string }> }) {
  return withApiErrorHandling(async () => {
    const rateLimited = await requireRateLimit({ scope: "api:giving:recurring-staff-cancel", request, limit: 20, windowMs: 60_000 });
    if (rateLimited) return rateLimited;
    const { session, organizationId } = await requirePermission("contributions:recurring:manage", "throw", { skipEntitlementGate: true });
    const { scheduleId } = await params;
    const gift = await cancelRecurringGift({
      organizationId,
      scheduleId,
      actor: { kind: "staff", userId: session.userId, email: session.userEmail },
    });
    return Response.json({ ok: true, data: { id: gift.id, status: gift.status } });
  });
}
