import { withApiErrorHandling } from "@/lib/api-route";
import { requirePermission } from "@/lib/auth-guards";
import { listRunningGifts } from "@/lib/giving/recurring-cancellation";

/** Staff list of running recurring gifts; names donors. */
export async function GET() {
  return withApiErrorHandling(async () => {
    const { organizationId } = await requirePermission("contributions:recurring:manage", "throw", { skipEntitlementGate: true });
    return Response.json({ ok: true, data: await listRunningGifts(organizationId) });
  });
}
