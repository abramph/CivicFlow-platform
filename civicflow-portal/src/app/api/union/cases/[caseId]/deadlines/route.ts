import { withApiErrorHandling } from "@/lib/api-route";
import { requireUnionCaseDeadlinesManage } from "@/lib/union/cases-guard";
import { addUnionCaseDeadline } from "@/lib/union/cases";
import { momentText, parseJsonBody, z } from "@/lib/validation";
import { momentFromInput } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";

const deadlineSchema = z.object({
  deadlineType: z.string().min(1).max(100),
  description: z.string().max(2000).nullable().optional(),
  dueAt: momentText,
  responsibleOrgMemberId: z.string().nullable().optional(),
});

export async function POST(request: Request, { params }: { params: Promise<{ caseId: string }> }) {
  return withApiErrorHandling(async () => {
    const { organizationId, session } = await requireUnionCaseDeadlinesManage();
    const { caseId } = await params;
    const input = await parseJsonBody(request, deadlineSchema);
    const timeZone = await getOrganizationTimeZone(organizationId);

    const created = await addUnionCaseDeadline({
      organizationId,
      caseId,
      deadlineType: input.deadlineType,
      description: input.description,
      dueAt: momentFromInput(input.dueAt, timeZone),
      responsibleOrgMemberId: input.responsibleOrgMemberId,
      actorUserId: session.userId,
    });
    return Response.json({ ok: true, data: created }, { status: 201 });
  });
}
