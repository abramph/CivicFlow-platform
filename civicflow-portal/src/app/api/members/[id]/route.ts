import { requirePermission, requireRole } from "@/lib/auth-guards";
import { withApiErrorHandling } from "@/lib/api-route";
import { createAuditEvent } from "@/lib/audit";
import { parseJsonBody, z } from "@/lib/validation";
import { prisma } from "@/lib/prisma";
import { requireRateLimit } from "@/lib/rate-limit";
import { updateMember, updateMemberSchema } from "@/lib/member-mutations";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiErrorHandling(async () => {
    const rateLimited = await requireRateLimit({
      scope: "api:members:write",
      request,
      limit: 30,
      windowMs: 60_000,
    });
    if (rateLimited) return rateLimited;

    const { session, organizationId } = await requirePermission("members:write", "throw");
    const { id } = await params;
    const input = await parseJsonBody(request, updateMemberSchema);

    const result = await updateMember(organizationId, { userId: session.userId, userEmail: session.userEmail }, id, input);
    if (!result.ok) {
      return Response.json({ ok: false, error: result.error }, { status: result.status });
    }

    return Response.json({ ok: true, data: result.data });
  });
}

/** Parts of a member's record that may go with it. Anything else is history to keep. */
const NOT_HISTORY = new Set(["timelineEvents", "invites", "groupMemberships"]);

/**
 * Deletes a member for good. Only for entries made by mistake: ending the
 * membership (./terminate) keeps the record, and is what the app offers.
 * Needs `{ "confirmMemberId": "<the member's id>" }` as its body.
 */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiErrorHandling(async () => {
    const rateLimited = await requireRateLimit({
      scope: "api:members:write",
      request,
      limit: 20,
      windowMs: 60_000,
    });
    if (rateLimited) return rateLimited;

    // Both: an owner can hand out permissions to lower roles, but not this one.
    await requireRole("ORG_ADMIN", "throw");
    const { session, organizationId } = await requirePermission("members:delete", "throw");
    const { id } = await params;

    const existing = await prisma.orgMember.findFirst({ where: { id, organizationId }, select: { id: true } });
    if (!existing) {
      return Response.json({ ok: false, error: "Member not found" }, { status: 404 });
    }

    const { confirmMemberId } = await parseJsonBody(request, z.object({ confirmMemberId: z.string().optional() }));
    if (confirmMemberId !== id) {
      return Response.json(
        { ok: false, code: "CONFIRMATION_REQUIRED", error: "Deleting a member can't be undone. Confirm it by sending the member's ID." },
        { status: 400 }
      );
    }

    return prisma.$transaction(
      async (tx) => {
        const member = await tx.orgMember.findFirst({ where: { id, organizationId }, include: { _count: true } });
        if (!member) return Response.json({ ok: false, error: "Member not found" }, { status: 404 });

        // Deleting the member would take dues, payments and attendance along,
        // and leave other records without a name.
        const history = Object.entries(member._count).filter(([name, count]) => count > 0 && !NOT_HISTORY.has(name));
        // These name the member without a relation, so _count leaves them out.
        const loose =
          (await tx.pendingPayment.count({ where: { organizationId, memberId: id } })) +
          (await tx.organizationMemberStripeCustomer.count({ where: { organizationId, memberId: id } })) +
          (await tx.attachment.count({ where: { organizationId, entityType: "MEMBER", entityId: id } }));
        if (history.length > 0 || loose > 0 || member.userId) {
          return Response.json(
            { ok: false, code: "MEMBER_HAS_HISTORY", error: "This member has records or an account, so they can't be deleted. End the membership instead; that keeps the records." },
            { status: 409 }
          );
        }

        await tx.orgMember.delete({ where: { id } });
        await createAuditEvent({
          organizationId,
          actorUserId: session.userId,
          actorEmail: session.userEmail,
          action: "delete",
          entityType: "member",
          entityId: id,
          metadata: { deleted: { id, email: member.email } },
          tx,
        });
        return Response.json({ ok: true });
      },
      { isolationLevel: "Serializable" }
    );
  });
}
