import { getServerSession } from "next-auth";
import { withApiErrorHandling } from "@/lib/api-route";
import { createAuditEvent } from "@/lib/audit";
import { authOptions } from "@/lib/authOptions";
import { getUserOrgMemberships } from "@/lib/org-context";
import { prisma } from "@/lib/prisma";
import { requireRateLimit } from "@/lib/rate-limit";
import { findOwnReceipt, receiptFileKey } from "@/lib/receipt-access";
import { getSignedObjectUrl } from "@/lib/storage";
import { assertOrganizationAccess } from "@/lib/subscription-gate";

const notFound = () => Response.json({ ok: false, error: "Receipt not found." }, { status: 404 });

/**
 * The link in receipt e-mails. The address proves nothing by itself: the
 * receipt opens only for the signed-in member it belongs to. Someone else's
 * receipt and one that does not exist get the same answer.
 */
export async function GET(request: Request, { params }: { params: Promise<{ receiptId: string }> }) {
  return withApiErrorHandling(async () => {
    const rateLimited = await requireRateLimit({ scope: "api:member-portal:receipt", request, limit: 30, windowMs: 60_000 });
    if (rateLimited) return rateLimited;

    const { receiptId } = await params;
    const session = await getServerSession(authOptions);
    if (!session?.userId) return new Response(null, { status: 302, headers: { Location: "/login" } });

    const row = await prisma.contributionReceipt.findUnique({ where: { id: receiptId }, select: { organizationId: true } });
    // Any active membership counts, staff included: officers give too.
    const membership = row && (await getUserOrgMemberships(session.userId)).find((m) => m.organizationId === row.organizationId);
    const receipt = membership?.memberId ? await findOwnReceipt(membership.organizationId, membership.memberId, receiptId) : null;
    const key = receipt && receiptFileKey(receipt);
    if (!key) return notFound();
    await assertOrganizationAccess(receipt.organizationId);

    await createAuditEvent({
      organizationId: receipt.organizationId,
      actorUserId: session.userId,
      action: "receipt.downloaded",
      entityType: "contribution_receipt",
      entityId: receipt.id,
      metadata: { receiptNumber: receipt.receiptNumber, via: "member" },
    });
    return new Response(null, {
      status: 302,
      headers: { Location: await getSignedObjectUrl(key, 60), "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
    });
  });
}
