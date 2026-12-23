import { hash } from "bcryptjs";
import { inPasswordTurn } from "@/lib/one-at-a-time";
import { requirePermission, roleRank } from "@/lib/auth-guards";
import type { Role } from "@/lib/rbac";
import { withApiErrorHandling } from "@/lib/api-route";
import { createAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { parseJsonBody, ValidationError, z } from "@/lib/validation";
import { lockAndAssertAdminSeatAvailable } from "@/lib/admin-seats";
import { roleRequiresAdministrativeSeat } from "@/lib/admin-seat-policy";
import { ENDED_PERSON_MESSAGE, findEndedPeople } from "@/lib/member-standing";

const createMembershipSchema = z.object({
  email: z.string().trim().email(),
  displayName: z.string().trim().min(1).max(160),
  role: z.enum(["ORG_OWNER", "ORG_ADMIN", "FINANCE", "STAFF", "READ_ONLY"]),
  temporaryPassword: z.string().min(10).max(120),
});

export async function GET() {
  return withApiErrorHandling(async () => {
    const { session, organizationId } = await requirePermission("users:read", "throw");

    const rows = await prisma.organizationMembership.findMany({
      where: { organizationId },
      orderBy: [{ role: "asc" }, { joinedAt: "asc" }],
      include: {
        user: {
          select: {
            id: true,
            email: true,
            displayName: true,
            createdAt: true,
          },
        },
      },
    });

    await createAuditEvent({
      organizationId,
      actorUserId: session.userId,
      actorEmail: session.userEmail,
      action: "list",
      entityType: "organization_membership",
      metadata: { count: rows.length },
    });

    return Response.json({ ok: true, data: rows });
  });
}

export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const { session, organizationId, role: actorRole } = await requirePermission("users:manage", "throw");
    const input = await parseJsonBody(request, createMembershipSchema);

    if (roleRank(input.role as Role) > roleRank(actorRole)) {
      throw new ValidationError("You cannot invite someone with a role higher than your own.");
    }

    let user = await prisma.user.findUnique({
      where: { email: input.email.trim().toLowerCase() },
    });

    // Staff access is not a way around reinstatement either.
    if ((await findEndedPeople(organizationId, [{ userId: user?.id, email: input.email }])).size > 0) {
      throw new ValidationError(ENDED_PERSON_MESSAGE);
    }

    if (!user) {
      user = await prisma.user.create({
        data: {
          email: input.email.trim().toLowerCase(),
          displayName: input.displayName.trim(),
          passwordHash: await inPasswordTurn(() => hash(input.temporaryPassword, 12), session.userId),
          emailVerified: false,
          mfaBackupCodes: [],
        },
      });
    } else if (!user.displayName && input.displayName.trim()) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: { displayName: input.displayName.trim() },
      });
    }

    // Only a role that actually consumes an administrative seat needs the
    // locked availability check below — creating a READ_ONLY (or an org's
    // custom-trimmed) membership never touches the seat pool.
    const willConsumeSeat = await roleRequiresAdministrativeSeat(organizationId, input.role as Role);

    const membership = await prisma.$transaction(async (tx) => {
      // Locking the org row (when a seat would be consumed) also serializes
      // this whole check-then-write against the duplicate-membership check
      // just below, for free.
      if (willConsumeSeat) {
        await lockAndAssertAdminSeatAvailable(tx, organizationId);
      }

      const existingMembership = await tx.organizationMembership.findFirst({
        where: {
          organizationId,
          userId: user.id,
        },
      });

      if (existingMembership) {
        throw new ValidationError("That user already has access to this organization.");
      }

      return tx.organizationMembership.create({
        data: {
          organizationId,
          userId: user.id,
          role: input.role,
        },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              displayName: true,
              createdAt: true,
            },
          },
        },
      });
    });

    await createAuditEvent({
      organizationId,
      actorUserId: session.userId,
      actorEmail: session.userEmail,
      action: "create",
      entityType: "organization_membership",
      entityId: membership.id,
      metadata: {
        email: membership.user.email,
        role: membership.role,
      },
    });

    return Response.json({ ok: true, data: membership }, { status: 201 });
  });
}
