import { withApiErrorHandling } from "@/lib/api-route";
import { checkVolunteerHoursAvailable, requireVolunteerHoursAuditAccess } from "@/lib/labs/pta/volunteer-hours/guard";
import { searchPaymentHouseholds } from "@/lib/labs/pta/volunteer-hours/household-payments";
import { requireRateLimit } from "@/lib/rate-limit";

/** GET /api/labs/pta/volunteer-hours/periods/:periodId/households?q=… — an
 * officer finds a family by name on the payments page. Only the officer's own
 * organization; works when buyouts are switched off, like the page. */
export async function GET(request: Request, { params }: { params: Promise<{ periodId: string }> }) {
  return withApiErrorHandling(async () => {
    const limited = await requireRateLimit({ scope: "api:pta:volunteer-payments:household-search", request, limit: 60, windowMs: 60_000 });
    if (limited) return limited;
    const { organizationId, can } = await requireVolunteerHoursAuditAccess("pta:volunteer-payments:record-offline");
    const { periodId } = await params;
    const query = new URL(request.url).searchParams.get("q") ?? "";
    const data = await searchPaymentHouseholds(organizationId, periodId, query, {
      canRecordOffline: (await checkVolunteerHoursAvailable(organizationId, "buyout")) && can("pta:volunteer-payments:record-offline"),
      canSettle: can("pta:volunteer-payments:refund"),
    });
    return Response.json({ ok: true, data });
  });
}
