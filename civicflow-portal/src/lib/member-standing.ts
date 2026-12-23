import type { MembershipStatus, Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * Who still belongs to an organization, and who no longer does.
 *
 * One place answers this for sign-in, invitations and messages, so that ending
 * a membership closes all of them at once. Coming back is only possible by
 * reinstating the member (member-lifecycle.ts).
 */

type Db = PrismaClient | Prisma.TransactionClient;

/** No sign-in, no invitation, no messages. */
export const ENDED_STATUSES = ["terminated", "suspended", "deactivated"] as const satisfies readonly MembershipStatus[];

/** May be invited to create a sign-in. "inactive" may not: that record has lapsed. */
export const INVITABLE_STATUSES = ["active", "pending", "retired"] as const satisfies readonly MembershipStatus[];

export function hasEnded(status: string | null | undefined): boolean {
  return (ENDED_STATUSES as readonly string[]).includes(status ?? "");
}

export function mayBeInvited(status: string): boolean {
  return (INVITABLE_STATUSES as readonly string[]).includes(status);
}

/** The last name every household's shared billing record is created with (see labs/pta/households.ts). */
export const HOUSEHOLD_BILLING_LAST_NAME = "(PTA Household)";

const sameEmail = (a: string | null | undefined, b: string | null | undefined) =>
  Boolean(a?.trim()) && a!.trim().toLowerCase() === b?.trim().toLowerCase();

export interface ClosedOrganizations {
  /** The person's own membership there was ended or suspended. */
  ended: Set<string>;
  /** Their login hangs on a household's shared billing record, but they are
   *  not (or no longer) one of that household's adults. */
  staleHouseholdLink: Set<string>;
}

/** Organizations this login must not open as a member, whatever rows still exist. */
export async function closedOrganizationsFor(userId: string, db: Db = prisma): Promise<ClosedOrganizations> {
  const [records, suspended] = await Promise.all([
    db.orgMember.findMany({
      where: { userId, OR: [{ membershipStatus: { in: [...ENDED_STATUSES] } }, { ptaHouseholdBilling: { isNot: null } }] },
      select: {
        organizationId: true,
        membershipStatus: true,
        user: { select: { email: true } },
        ptaHouseholdBilling: { select: { status: true, adults: { select: { userId: true, email: true } } } },
      },
    }),
    db.organizationMembership.findMany({ where: { userId, status: "suspended" }, select: { organizationId: true } }),
  ]);

  const ended = new Set(suspended.map((row) => row.organizationId));
  const staleHouseholdLink = new Set<string>();
  for (const record of records) {
    const household = record.ptaHouseholdBilling;
    if (!household) {
      ended.add(record.organizationId);
      continue;
    }
    const isCurrentAdult = household.adults.some((adult) => adult.userId === userId || (!adult.userId && sameEmail(adult.email, record.user?.email)));
    if (household.status !== "ACTIVE" || hasEnded(record.membershipStatus) || !isCurrentAdult) staleHouseholdLink.add(record.organizationId);
  }
  return { ended, staleHouseholdLink };
}

/**
 * The people among `candidates` whose own membership in this organization has
 * ended, recognized by their login or by their e-mail address. The address
 * counts too: a second record or a household entry for the same person must
 * not be a way back in. Returns the indexes of the candidates concerned.
 */
export async function findEndedPeople(
  organizationId: string,
  candidates: { userId?: string | null; email?: string | null }[],
  db: Db = prisma
): Promise<Set<number>> {
  const userIds = candidates.map((c) => c.userId).filter((id): id is string => Boolean(id));
  const emails = [...new Set(candidates.map((c) => c.email?.trim().toLowerCase()).filter((email): email is string => Boolean(email)))];
  if (userIds.length === 0 && emails.length === 0) return new Set();

  const [records, suspended] = await Promise.all([
    db.orgMember.findMany({
      where: {
        organizationId,
        membershipStatus: { in: [...ENDED_STATUSES] },
        ptaHouseholdBilling: null,
        lastName: { not: HOUSEHOLD_BILLING_LAST_NAME },
      },
      select: { userId: true, email: true },
    }),
    db.organizationMembership.findMany({
      where: { organizationId, status: "suspended" },
      select: { userId: true, user: { select: { email: true } } },
    }),
  ]);
  const endedUserIds = new Set([...records, ...suspended].map((row) => row.userId));
  const endedEmails = new Set([...records.map((row) => row.email), ...suspended.map((row) => row.user.email)].map((email) => email?.trim().toLowerCase()));

  const found = new Set<number>();
  candidates.forEach((candidate, index) => {
    const email = candidate.email?.trim().toLowerCase();
    if ((candidate.userId && endedUserIds.has(candidate.userId)) || (email && endedEmails.has(email))) found.add(index);
  });
  return found;
}

export type InviteRefusal = "ended" | "lapsed" | "household_record";

export const INVITE_REFUSALS: Record<InviteRefusal, string> = {
  ended:
    "This person's membership in your organization has ended or is suspended, so they can't be invited. Use Reinstate Membership on their member page first.",
  lapsed: "This member is marked inactive. Set their status to Active before inviting them.",
  household_record: "This is a family's shared record. Invite the adults one by one from the household page.",
};

/** Why each of these members may not be given a sign-in; members who may are not in the result. */
export async function inviteRefusals(
  organizationId: string,
  members: { id: string; userId?: string | null; email: string | null; lastName: string; membershipStatus: string }[],
  db: Db = prisma
): Promise<Map<string, InviteRefusal>> {
  const ended = await findEndedPeople(organizationId, members, db);
  const refusals = new Map<string, InviteRefusal>();
  const households = new Set(
    members.length
      ? (
          await db.ptaHousehold.findMany({ where: { organizationId, orgMemberId: { in: members.map((member) => member.id) } }, select: { orgMemberId: true } })
        ).map((household) => household.orgMemberId)
      : []
  );
  members.forEach((member, index) => {
    if (households.has(member.id) || member.lastName === HOUSEHOLD_BILLING_LAST_NAME) refusals.set(member.id, "household_record");
    else if (hasEnded(member.membershipStatus) || ended.has(index)) refusals.set(member.id, "ended");
    else if (!mayBeInvited(member.membershipStatus)) refusals.set(member.id, "lapsed");
  });
  return refusals;
}

export const ENDED_PERSON_MESSAGE =
  "This person's membership in your organization has ended or is suspended. Use Reinstate Membership on their member page to let them back in.";
