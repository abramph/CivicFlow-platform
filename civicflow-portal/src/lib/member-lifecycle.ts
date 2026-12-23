import type { OrgMember, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { AdminSeatLimitError, lockAndAssertAdminSeatAvailable } from "@/lib/admin-seats";
import { roleRequiresAdministrativeSeat } from "@/lib/admin-seat-policy";
import { createAuditEvent } from "@/lib/audit";
import { createMemberTimelineEvent } from "@/lib/member-timeline";
import { sendOrganizationMemberPush } from "@/lib/notifications/send";
import { MemberLifecycleError } from "@/lib/member-lifecycle-errors";
import { TERMINATION_REASONS } from "@/lib/member-lifecycle-reasons";
import { hasAnotherActiveOwner, isOwnerRole, lockOrganizationOwners } from "@/lib/last-owner";
import { ENDED_STATUSES, hasEnded } from "@/lib/member-standing";
import { roleRank, type Role } from "@/lib/rbac";
import { canDoForOrg } from "@/lib/role-permissions";

/**
 * Member termination / reinstatement — service layer. Every write to
 * membershipStatus involving "terminated" goes through here, never a raw
 * `prisma.orgMember.update({ data: { membershipStatus: ... } })` at a call
 * site. See docs/member-lifecycle-termination.md for the design rationale.
 */

export { TERMINATION_REASONS } from "@/lib/member-lifecycle-reasons";
export type { TerminationReasonCode } from "@/lib/member-lifecycle-reasons";

const EFFECTIVE_DATE_BOUND_MS = 5 * 365 * 24 * 60 * 60 * 1000;

/** Today's calendar date in the organization's time zone, as YYYY-MM-DD. */
async function organizationToday(organizationId: string): Promise<string> {
  const settings = await prisma.orgSettings.findUnique({ where: { organizationId }, select: { timezone: true } });
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: settings?.timezone ?? "America/New_York" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

/** Both actions take effect at once, so a later date would be untrue. */
async function assertNotInFuture(organizationId: string, date: Date, action: "Termination" | "Reinstatement") {
  const day = date.toISOString().slice(0, 10);
  // Forms send the date in the browser's or in universal time; either "today" is accepted.
  if (day > new Date().toISOString().slice(0, 10) && day > (await organizationToday(organizationId))) {
    throw new MemberLifecycleError(
      "INVALID_EFFECTIVE_DATE",
      `The effective date can't be in the future. ${action} takes effect at once, so come back on that day.`
    );
  }
}

function assertValidEffectiveDate(raw: string | undefined): Date {
  if (!raw) {
    throw new MemberLifecycleError("INVALID_EFFECTIVE_DATE", "An effective date is required.");
  }
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw new MemberLifecycleError("INVALID_EFFECTIVE_DATE", "The effective date is not a valid date.");
  }
  const deltaMs = Math.abs(date.getTime() - Date.now());
  if (deltaMs > EFFECTIVE_DATE_BOUND_MS) {
    throw new MemberLifecycleError("INVALID_EFFECTIVE_DATE", "The effective date must be within 5 years of today.");
  }
  return date;
}

function resolveReasonText(reasonCode: string | undefined, reasonOther: string | undefined): string {
  if (!reasonCode) {
    throw new MemberLifecycleError("TERMINATION_REASON_REQUIRED", "A termination reason is required.");
  }
  const known = TERMINATION_REASONS.find((r) => r.value === reasonCode);
  if (!known) {
    throw new MemberLifecycleError("TERMINATION_REASON_REQUIRED", "Unrecognized termination reason.");
  }
  if (known.value === "OTHER") {
    const trimmed = (reasonOther ?? "").trim();
    if (!trimmed) {
      throw new MemberLifecycleError("TERMINATION_REASON_REQUIRED", 'A description is required when reason is "Other".');
    }
    return trimmed;
  }
  return known.label;
}

/**
 * Switches off the sign-in that belongs to a member whose membership is being
 * ended or suspended, and withdraws invitations not yet used. Refuses when it
 * would leave the organization without an owner, or when the login holds a
 * higher role than the person doing it. Returns the login's membership id, or
 * null if there was no active one.
 */
export async function suspendMemberAccess(
  tx: Prisma.TransactionClient,
  input: { organizationId: string; memberId: string; userId: string | null; actorUserId: string | null }
): Promise<string | null> {
  await tx.memberInvite.deleteMany({ where: { organizationId: input.organizationId, memberId: input.memberId, acceptedAt: null } });
  if (!input.userId) return null;

  await lockOrganizationOwners(tx, input.organizationId);
  const [linked, actor] = await Promise.all([
    tx.organizationMembership.findFirst({
      where: { organizationId: input.organizationId, userId: input.userId, status: "active" },
      select: { id: true, role: true },
    }),
    input.actorUserId
      ? tx.organizationMembership.findFirst({
          where: { organizationId: input.organizationId, userId: input.actorUserId, status: "active" },
          select: { role: true },
        })
      : null,
  ]);
  if (!linked) return null;

  if (isOwnerRole(linked.role) && !(await hasAnotherActiveOwner(tx, input.organizationId, input.userId))) {
    throw new MemberLifecycleError(
      "LAST_OWNER_CANNOT_BE_TERMINATED",
      "This member holds the organization's only active owner access. Assign owner access to another user first."
    );
  }
  if (linked.role !== "MEMBER" && roleRank(linked.role as Role) > roleRank((actor?.role ?? "MEMBER") as Role)) {
    throw new MemberLifecycleError("MEMBER_OUTRANKS_ACTOR", "You cannot end the access of someone whose role is higher than your own.");
  }

  await tx.organizationMembership.update({ where: { id: linked.id }, data: { status: "suspended" } });
  return linked.id;
}

/**
 * Gives a reinstated member their sign-in back. A staff role returns only if
 * the person reinstating could assign it themselves and an administrative seat
 * is free; otherwise the person comes back as an ordinary member and the role
 * is given again under Users & Roles. Returns the role restored, or null if
 * the member has no login.
 */
async function restoreMemberAccess(
  tx: Prisma.TransactionClient,
  input: { organizationId: string; userId: string | null; actorUserId: string }
): Promise<Role | null> {
  const { organizationId, userId } = input;
  if (!userId) return null;
  await lockOrganizationOwners(tx, organizationId);
  const [linked, actor] = await Promise.all([
    tx.organizationMembership.findFirst({ where: { organizationId, userId }, select: { id: true, role: true, status: true } }),
    tx.organizationMembership.findFirst({ where: { organizationId, userId: input.actorUserId, status: "active" }, select: { role: true } }),
  ]);
  if (!linked) {
    await tx.organizationMembership.create({ data: { organizationId, userId, role: "MEMBER" } });
    return "MEMBER";
  }
  if (linked.status === "active") return linked.role as Role;

  let role = linked.role as Role;
  if (role !== "MEMBER") {
    const actorRole = (actor?.role ?? "MEMBER") as Role;
    if (roleRank(role) > roleRank(actorRole) || !(await canDoForOrg(organizationId, actorRole, "users:manage"))) {
      role = "MEMBER";
    } else if (await roleRequiresAdministrativeSeat(organizationId, role)) {
      try {
        await lockAndAssertAdminSeatAvailable(tx, organizationId);
      } catch (error) {
        if (!(error instanceof AdminSeatLimitError)) throw error;
        role = "MEMBER";
      }
    }
  }
  await tx.organizationMembership.update({ where: { id: linked.id }, data: { status: "active", role } });
  return role;
}

export async function terminateMember(input: {
  organizationId: string;
  memberId: string;
  actorUserId: string;
  actorEmail?: string | null;
  reasonCode: string | undefined;
  reasonOther?: string;
  effectiveDate: string | undefined;
  internalNotes?: string | null;
}): Promise<OrgMember> {
  const reasonText = resolveReasonText(input.reasonCode, input.reasonOther);
  const effectiveDate = assertValidEffectiveDate(input.effectiveDate);
  await assertNotInFuture(input.organizationId, effectiveDate, "Termination");

  const { updated, previousStatus, suspendedMembershipId } = await prisma.$transaction(async (tx) => {
    const existing = await tx.orgMember.findFirst({ where: { id: input.memberId, organizationId: input.organizationId } });
    if (!existing) {
      throw new MemberLifecycleError("MEMBER_NOT_FOUND", "Member not found.");
    }
    if (existing.membershipStatus === "terminated") {
      throw new MemberLifecycleError("MEMBER_ALREADY_TERMINATED", "This member is already terminated.");
    }

    const suspendedMembershipId = await suspendMemberAccess(tx, {
      organizationId: input.organizationId,
      memberId: existing.id,
      userId: existing.userId,
      actorUserId: input.actorUserId,
    });

    const { count } = await tx.orgMember.updateMany({
      where: { id: existing.id, organizationId: input.organizationId, membershipStatus: { not: "terminated" } },
      data: {
        membershipStatus: "terminated",
        statusChangedAt: effectiveDate,
        statusChangedByUserId: input.actorUserId,
        statusChangeReason: reasonText,
      },
    });
    if (count === 0) {
      throw new MemberLifecycleError("MEMBER_ALREADY_TERMINATED", "This member was just terminated by someone else. Refresh and try again.");
    }

    const updated = await tx.orgMember.findUniqueOrThrow({ where: { id: existing.id } });
    return { updated, previousStatus: existing.membershipStatus, suspendedMembershipId };
  });

  await createAuditEvent({
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    actorEmail: input.actorEmail,
    action: "terminate",
    entityType: "member",
    entityId: updated.id,
    metadata: { before: { membershipStatus: previousStatus }, after: { membershipStatus: updated.membershipStatus }, reasonCode: input.reasonCode, accessSuspended: Boolean(suspendedMembershipId) },
  });

  await createMemberTimelineEvent({
    organizationId: input.organizationId,
    memberId: updated.id,
    eventType: "TERMINATED",
    title: "Membership terminated",
    description: input.internalNotes ? `${reasonText} — ${input.internalNotes}` : reasonText,
    oldValue: { membershipStatus: previousStatus },
    newValue: { membershipStatus: "terminated", reasonCode: input.reasonCode, reason: reasonText, effectiveDate: effectiveDate.toISOString(), accessSuspended: Boolean(suspendedMembershipId) },
    occurredAt: effectiveDate,
    createdByUserId: input.actorUserId,
  });

  await sendOrganizationMemberPush({
    organizationId: input.organizationId,
    memberId: updated.id,
    category: "MEMBERSHIP_UPDATE",
    body: "Your membership status was updated.",
    deepLink: "/dues",
    required: true,
  }).catch(() => null);

  return updated;
}

/**
 * The one way back for a member whose membership was terminated, suspended or
 * deactivated: active status and their sign-in return together. Also repairs
 * members reinstated before the sign-in was restored too: status active, but
 * the login still suspended.
 */
export async function reinstateMember(input: {
  organizationId: string;
  memberId: string;
  actorUserId: string;
  actorEmail?: string | null;
  reason: string | undefined;
  effectiveDate: string | undefined;
  internalNotes?: string | null;
}): Promise<OrgMember> {
  const trimmedReason = (input.reason ?? "").trim();
  if (!trimmedReason) {
    throw new MemberLifecycleError("REINSTATEMENT_REASON_REQUIRED", "A reinstatement reason is required.");
  }
  const effectiveDate = assertValidEffectiveDate(input.effectiveDate);
  await assertNotInFuture(input.organizationId, effectiveDate, "Reinstatement");

  const { updated, previousStatus, restoredRole } = await prisma.$transaction(async (tx) => {
    const existing = await tx.orgMember.findFirst({ where: { id: input.memberId, organizationId: input.organizationId } });
    if (!existing) {
      throw new MemberLifecycleError("MEMBER_NOT_FOUND", "Member not found.");
    }
    const ended = hasEnded(existing.membershipStatus);
    // Read under the lock, so two people reinstating at once can't both do it.
    if (!ended) await lockOrganizationOwners(tx, input.organizationId);
    const accessSuspended =
      !ended &&
      existing.userId !== null &&
      (await tx.organizationMembership.count({ where: { organizationId: input.organizationId, userId: existing.userId, status: "suspended" } })) > 0;
    if (!ended && !accessSuspended) {
      throw new MemberLifecycleError("MEMBER_NOT_TERMINATED", "This member's membership has not ended, so there is nothing to reinstate.");
    }

    const { count } = await tx.orgMember.updateMany({
      where: {
        id: existing.id,
        organizationId: input.organizationId,
        membershipStatus: ended ? { in: [...ENDED_STATUSES] } : existing.membershipStatus,
      },
      data: {
        membershipStatus: ended ? "active" : existing.membershipStatus,
        statusChangedAt: effectiveDate,
        statusChangedByUserId: input.actorUserId,
        statusChangeReason: trimmedReason,
      },
    });
    if (count === 0) {
      throw new MemberLifecycleError("MEMBER_NOT_TERMINATED", "This member was just reinstated by someone else. Refresh and try again.");
    }
    const restoredRole = await restoreMemberAccess(tx, {
      organizationId: input.organizationId,
      userId: existing.userId,
      actorUserId: input.actorUserId,
    });

    const updated = await tx.orgMember.findUniqueOrThrow({ where: { id: existing.id } });
    return { updated, previousStatus: existing.membershipStatus, restoredRole };
  });

  await createAuditEvent({
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    actorEmail: input.actorEmail,
    action: "reinstate",
    entityType: "member",
    entityId: updated.id,
    metadata: { before: { membershipStatus: previousStatus }, after: { membershipStatus: updated.membershipStatus }, restoredRole },
  });

  await createMemberTimelineEvent({
    organizationId: input.organizationId,
    memberId: updated.id,
    eventType: "REACTIVATED",
    title: "Membership reinstated",
    description: input.internalNotes ? `${trimmedReason} — ${input.internalNotes}` : trimmedReason,
    oldValue: { membershipStatus: previousStatus },
    newValue: { membershipStatus: updated.membershipStatus, reason: trimmedReason, accessRestored: restoredRole !== null, effectiveDate: effectiveDate.toISOString() },
    occurredAt: effectiveDate,
    createdByUserId: input.actorUserId,
  });

  await sendOrganizationMemberPush({
    organizationId: input.organizationId,
    memberId: updated.id,
    category: "MEMBERSHIP_UPDATE",
    body: "Your membership status was updated.",
    deepLink: "/dues",
    required: true,
  }).catch(() => null);

  return updated;
}
