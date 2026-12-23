import type { Prisma } from "@prisma/client";

/**
 * An organization must always keep somebody who can run it. Every change that
 * takes an owner away (another role, removing access, ending or suspending a
 * membership, deleting an account) asks here first, inside its transaction.
 */

/** SUPER_ADMIN is the legacy name for an owner (see rbac.ts). */
export const OWNER_ROLES = ["ORG_OWNER", "SUPER_ADMIN"] as const;

export function isOwnerRole(role: string): boolean {
  return (OWNER_ROLES as readonly string[]).includes(role);
}

/**
 * Makes changes to one organization's owners take turns. Must run before the
 * owners are read: two owners removing each other at the same moment would
 * otherwise each still see the other. Same lock as the administrative seats.
 */
export async function lockOrganizationOwners(tx: Prisma.TransactionClient, organizationId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR UPDATE`;
}

/**
 * Whether somebody other than this user can act as owner right now. An owner
 * who never confirmed their e-mail address cannot sign in and does not count.
 */
export async function hasAnotherActiveOwner(tx: Prisma.TransactionClient, organizationId: string, exceptUserId: string): Promise<boolean> {
  const others = await tx.organizationMembership.count({
    where: {
      organizationId,
      status: "active",
      role: { in: [...OWNER_ROLES] },
      userId: { not: exceptUserId },
      user: { deletedAt: null, emailVerified: true },
    },
  });
  return others > 0;
}

export const LAST_OWNER_MESSAGE =
  "This is the organization's only active owner. Make another person an owner first, and have them sign in, before changing this one.";
