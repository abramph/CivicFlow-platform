import { withApiErrorHandling } from "@/lib/api-route";
import { requirePtaAccess, requirePtaVertical } from "@/lib/labs/pta/guard";
import { requireOrganization } from "@/lib/auth-guards";
import { createPtaVolunteerOpportunity, listPtaVolunteerOpportunities, withoutOtherVolunteers } from "@/lib/labs/pta/volunteers";
import { momentText, parseJsonBody, readMoments, z } from "@/lib/validation";
import { getOrganizationTimeZone } from "@/lib/organization-time";

/** Any organization member (including a plain parent, MEMBER role) can browse open opportunities — read access here is intentionally NOT gated by pta:volunteers:manage, only by the PTA vertical check + an active session. */
export async function GET() {
  return withApiErrorHandling(async () => {
    const { organizationId, session, can } = await requireOrganization("throw");
    await requirePtaVertical(organizationId);
    const opportunities = await listPtaVolunteerOpportunities(organizationId);
    return Response.json({ ok: true, data: can("pta:volunteers:manage") ? opportunities : opportunities.map((row) => withoutOtherVolunteers(row, session.userId)) });
  });
}

const createSchema = z.object({
  title: z.string().min(1),
  eventId: z.string().nullable().optional(),
  committeeId: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  instructions: z.string().nullable().optional(),
  schoolYear: z.string().nullable().optional(),
  coordinatorUserId: z.string().nullable().optional(),
  startAt: momentText.nullable().optional(),
  endAt: momentText.nullable().optional(),
  signupDeadline: momentText.nullable().optional(),
  cancellationDeadline: momentText.nullable().optional(),
  supplyRequest: z.string().nullable().optional(),
  status: z.enum(["DRAFT", "OPEN"]).optional(),
});

export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const { organizationId, session } = await requirePtaAccess("pta:volunteers:manage");
    const typed = await parseJsonBody(request, createSchema);
    const input = readMoments(typed, ["startAt", "endAt", "signupDeadline", "cancellationDeadline"], await getOrganizationTimeZone(organizationId));
    const opportunity = await createPtaVolunteerOpportunity({ organizationId, actorUserId: session.userId, actorEmail: session.userEmail, ...input });
    return Response.json({ ok: true, data: opportunity });
  });
}
