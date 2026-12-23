import { withApiErrorHandling } from "@/lib/api-route";
import { requirePtaAccess } from "@/lib/labs/pta/guard";
import { createElection, listElections } from "@/lib/labs/pta/elections";
import { momentText, parseJsonBody, readMoments, z } from "@/lib/validation";
import { getOrganizationTimeZone } from "@/lib/organization-time";

export async function GET() {
  return withApiErrorHandling(async () => {
    const { organizationId } = await requirePtaAccess("pta:elections:view");
    const elections = await listElections(organizationId);
    return Response.json({ ok: true, data: elections });
  });
}

const createSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(4000).nullable().optional(),
  mode: z.enum(["OPEN", "SECRET_BALLOT"]).optional(),
  eligibilityNote: z.string().max(2000).nullable().optional(),
  votingOpensAt: momentText.nullable().optional(),
  votingClosesAt: momentText.nullable().optional(),
});

export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const { organizationId, session } = await requirePtaAccess("pta:elections:manage");
    const typed = await parseJsonBody(request, createSchema);
    const input = readMoments(typed, ["votingOpensAt", "votingClosesAt"], await getOrganizationTimeZone(organizationId));
    const election = await createElection({
      organizationId,
      ...input,
      actorUserId: session.userId,
      actorEmail: session.userEmail,
    });
    return Response.json({ ok: true, data: election }, { status: 201 });
  });
}
