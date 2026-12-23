import { withApiErrorHandling } from "@/lib/api-route";
import { requirePtaAccess } from "@/lib/labs/pta/guard";
import { addPtaVolunteerSlot } from "@/lib/labs/pta/volunteers";
import { momentText, parseJsonBody, readMoments, z } from "@/lib/validation";
import { getOrganizationTimeZone } from "@/lib/organization-time";

const bodySchema = z.object({
  label: z.string().nullable().optional(),
  startAt: momentText.nullable().optional(),
  endAt: momentText.nullable().optional(),
  capacity: z.number().int().min(1),
  minNeeded: z.number().int().min(0).nullable().optional(),
  defaultCreditedMinutes: z.number().int().min(0).nullable().optional(),
  locationOverride: z.string().nullable().optional(),
  sortOrder: z.number().int().optional(),
});

export async function POST(request: Request, { params }: { params: Promise<{ opportunityId: string }> }) {
  return withApiErrorHandling(async () => {
    const { organizationId, session } = await requirePtaAccess("pta:volunteers:manage");
    const { opportunityId } = await params;
    const typed = await parseJsonBody(request, bodySchema);
    const input = readMoments(typed, ["startAt", "endAt"], await getOrganizationTimeZone(organizationId));
    const slot = await addPtaVolunteerSlot(organizationId, opportunityId, input, session.userId, session.userEmail);
    return Response.json({ ok: true, data: slot });
  });
}
