import { ForbiddenError, requirePermission } from "@/lib/auth-guards";
import { withApiErrorHandling } from "@/lib/api-route";
import { prisma } from "@/lib/prisma";
import { parseJsonBody } from "@/lib/validation";
import { createCommunicationCampaign, createCampaignSchema } from "@/lib/communication-campaign-mutations";
import { PERSONAL_CHOICE_DENIED, choosesByPersonalDetails } from "@/lib/reports/report-access";

export async function GET() {
  return withApiErrorHandling(async () => {
    const { organizationId, can } = await requirePermission("communications:read", "throw");
    const rows = await prisma.communicationCampaign.findMany({ where: { organizationId }, orderBy: { createdAt: "desc" }, include: { _count: { select: { recipients: true } } }, take: 100 });
    return Response.json({ ok: true, data: rows.map((row) => (choosesByPersonalDetails(row.recipientFilter, can) ? { ...row, recipientFilter: null } : row)) });
  });
}

export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const { session, organizationId, can } = await requirePermission("communications:write", "throw");
    const input = await parseJsonBody(request, createCampaignSchema);
    if (choosesByPersonalDetails(input.recipientFilter?.memberFilters, can)) throw new ForbiddenError(PERSONAL_CHOICE_DENIED);

    const campaign = await createCommunicationCampaign(organizationId, { userId: session.userId, userEmail: session.userEmail }, input);

    return Response.json({ ok: true, data: campaign }, { status: 201 });
  });
}
