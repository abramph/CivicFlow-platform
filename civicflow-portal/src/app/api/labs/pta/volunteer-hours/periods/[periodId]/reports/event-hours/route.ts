import { withApiErrorHandling } from "@/lib/api-route";
import { requireVolunteerHoursAccess } from "@/lib/labs/pta/volunteer-hours/guard";
import { buildEventHoursReportData } from "@/lib/labs/pta/volunteer-hours/reports/event-hours";
import { parseVolunteerReportFilters, resolveGeneratedByName } from "@/lib/labs/pta/volunteer-hours/reports/shared";
import { getOrganizationTimeZone } from "@/lib/organization-time";

/** GET — Report C: Event Volunteer-Hours Report, on-screen JSON (spec §11). */
export async function GET(request: Request, { params }: { params: Promise<{ periodId: string }> }) {
  return withApiErrorHandling(async () => {
    const { organizationId, session } = await requireVolunteerHoursAccess("pta:volunteer-reports:view", "reports");
    const { periodId } = await params;
    const filters = parseVolunteerReportFilters(new URL(request.url), periodId, await getOrganizationTimeZone(organizationId));
    const generatedByName = await resolveGeneratedByName(session.userId);
    const data = await buildEventHoursReportData(organizationId, filters, generatedByName);
    return Response.json({ ok: true, data });
  });
}
