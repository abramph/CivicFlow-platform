import { withApiErrorHandling } from "@/lib/api-route";
import { seesPersonalDetails } from "@/lib/member-visibility";
import { requireMemberIntakeView } from "@/lib/member-intake/forms";
import { getSubmissionDetail } from "@/lib/member-intake/review";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiErrorHandling(async () => {
    const { organizationId, can } = await requireMemberIntakeView();
    const { id } = await params;
    const detail = await getSubmissionDetail(organizationId, id, seesPersonalDetails(can));
    return Response.json({ ok: true, data: detail });
  });
}
