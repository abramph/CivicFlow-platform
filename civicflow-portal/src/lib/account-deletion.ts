import crypto from "crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { OWNER_ROLES, hasAnotherActiveOwner, lockOrganizationOwners } from "@/lib/last-owner";
import { prisma } from "@/lib/prisma";
import { SUPPORT_EMAIL } from "@/lib/brand";

/**
 * Submission-blocker sprint (2026-08) — self-service account deletion.
 *
 * THE RULE: a User row is never hard-deleted. It is anonymized in place.
 *
 * Why: the schema's own FK design makes a hard delete actively wrong.
 * Message.sender and ConversationParticipant.user are `onDelete: Cascade` —
 * deleting the row would delete every message this user ever sent in a
 * SHARED conversation, destroying other participants' history.
 * RecurringContributionSchedule.contributorUser, Pledge.contributorUser,
 * PtaConcernAssignee.user, OrganizationMemberStripeCustomer.user, and
 * GivingCustomer.user are `onDelete: Restrict` — a hard delete would simply
 * fail outright if the user has any live financial commitment or open
 * assignment. Every "who did this" attribution field elsewhere in the
 * schema (createdBy, sentBy, reviewedBy, uploadedBy, ...) is already
 * `onDelete: SetNull`, and AuditEvent.actorId is a plain denormalized
 * string with no FK at all — both were clearly designed around the row
 * continuing to exist. Anonymizing in place is not a compromise; it's what
 * the schema was built for.
 *
 * A user account and an organization are separate objects. Deleting the
 * former must never delete the latter, its contribution/audit/case history,
 * or any other organizational record merely because this user happened to
 * be an officer or owner of it.
 */

export class AccountDeletionError extends Error {
  readonly status: number;
  readonly code: string;
  readonly blockedByOrganizations?: { id: string; name: string }[];
  readonly failedRecurringGifts?: { organizationName: string; fundName: string }[];

  constructor(
    message: string,
    opts: {
      status?: number;
      code: string;
      blockedByOrganizations?: { id: string; name: string }[];
      failedRecurringGifts?: { organizationName: string; fundName: string }[];
    }
  ) {
    super(message);
    this.name = "AccountDeletionError";
    this.status = opts.status ?? 409;
    this.code = opts.code;
    this.blockedByOrganizations = opts.blockedByOrganizations;
    this.failedRecurringGifts = opts.failedRecurringGifts;
  }
}

/**
 * Organizations where this user is the ONLY active ORG_OWNER. Deletion must
 * be blocked for all of them — never an automatic successor, per explicit
 * instruction. The caller must transfer ownership (promote another member
 * to ORG_OWNER, or have an existing ORG_OWNER take over) before deletion can
 * proceed for that organization's membership.
 */
export async function findSoleOwnerOrganizations(
  userId: string,
  db: PrismaClient | Prisma.TransactionClient = prisma,
  /** Inside the deleting transaction: two owners deleting at once take turns. */
  lock = false
): Promise<{ id: string; name: string }[]> {
  const ownedMemberships = await db.organizationMembership.findMany({
    where: { userId, role: { in: [...OWNER_ROLES] }, status: "active" },
    // Always the same order, so that two deletions can't wait for each other.
    orderBy: { organizationId: "asc" },
    select: { organizationId: true, organization: { select: { name: true } } },
  });
  if (ownedMemberships.length === 0) return [];

  const blocked: { id: string; name: string }[] = [];
  for (const membership of ownedMemberships) {
    if (lock) await lockOrganizationOwners(db, membership.organizationId);
    if (!(await hasAnotherActiveOwner(db, membership.organizationId, userId))) {
      blocked.push({ id: membership.organizationId, name: membership.organization.name });
    }
  }
  return blocked;
}

function anonymizedEmail(userId: string): string {
  return `deleted-${userId}@deleted.getunestra.com`;
}

/**
 * Deletes (anonymizes) a user's Unestra account. Idempotent: calling this a
 * second time on an already-deleted user is a safe no-op (returns
 * "ALREADY_DELETED" rather than throwing or re-anonymizing).
 *
 * Data classification (documented here so the privacy policy can describe
 * this accurately — see docs/account-deletion-data-classification.md):
 *
 * DELETE outright (pure personal/session/access data, no historical value):
 *  - OrganizationMembership rows (org access grants)
 *  - MfaChallengeToken, AccountVerificationToken (auth session artifacts)
 *  - MobileDeviceToken (push notification registrations)
 *  - SavedFilter (personal UI preferences)
 *  - PlatformAccess (this user's own platform-admin grant, if any)
 *
 * ANONYMIZE the User row itself (credentials/identity, login must become
 * permanently impossible, but the row id stays stable so every historical
 * FK reference above stays valid):
 *  - email -> deleted-{id}@deleted.getunestra.com (frees the real address
 *    for reuse; email is a required unique column, can't be null)
 *  - displayName, phone -> null
 *  - passwordHash -> random unusable value (defense in depth beyond the
 *    deletedAt login check)
 *  - mfaEnabled/mfaSecret/mfaBackupCodes/phoneVerified/emailVerified -> cleared
 *  - mobileTokenVersion -> incremented (invalidates every outstanding mobile
 *    JWT immediately, same mechanism already used for password reset)
 *  - deletedAt -> now (the actual "this account is gone" flag; checked by
 *    login and session resolution)
 *
 * UNLINK but preserve the org-owned record (roster/case data belongs to the
 * organization, not the user's login identity):
 *  - OrgMember.userId -> null, for every OrgMember row across every org
 *  - PtaHouseholdAdult.userId -> null, for every row across every org
 *
 * RETAIN untouched, permanently, attributed to the now-anonymized row id
 * (financial, audit, and case records — required for accounting, legal,
 * and organizational-history reasons, and this is exactly what the
 * onDelete: SetNull design already assumes elsewhere):
 *  - Contribution, ContributionAdjustment, ContributionStatement, Pledge,
 *    RecurringContributionSchedule, ReimbursementRequest, PaymentReport
 *  - AuditEvent (no FK to begin with — actorId/actorEmail are denormalized)
 *  - Meeting/MeetingMinutes/MeetingMotion/AttendanceRecord and every other
 *    "createdBy"/"recordedBy" attribution field (all SetNull already)
 *  - Message/ConversationParticipant (never touched at all — the row isn't
 *    deleted, so the Cascade relations never fire)
 *  - Union case records, PTA governance documents, HOA records, etc.
 */
export async function deleteUserAccount(input: {
  userId: string;
  reason?: string | null;
}): Promise<"DELETED" | "ALREADY_DELETED"> {
  return (await deleteUserAccountDetailed(input)).outcome;
}

export interface CancelledRecurringGift {
  organizationName: string;
  fundName: string;
  amount: number;
  currency: string;
  frequency: string;
}

export interface AccountDeletionOutcome {
  outcome: "DELETED" | "ALREADY_DELETED";
  /** Recurring gifts that were cancelled as part of this deletion. */
  cancelledRecurringGifts: CancelledRecurringGift[];
}

/**
 * What the person must be shown BEFORE confirming: whether deletion is
 * currently possible (sole-owner block) and which recurring gifts it will
 * cancel. Read-only.
 */
export async function getAccountDeletionPreflight(userId: string): Promise<{
  blockedByOrganizations: { id: string; name: string }[];
  recurringGifts: CancelledRecurringGift[];
}> {
  const { listRecurringGiftsAffectedByDeletion } = await import("@/lib/giving/recurring-account-deletion");
  const [blockedByOrganizations, gifts] = await Promise.all([
    findSoleOwnerOrganizations(userId),
    listRecurringGiftsAffectedByDeletion(userId),
  ]);
  return {
    blockedByOrganizations,
    recurringGifts: gifts.map((g) => ({
      organizationName: g.organizationName,
      fundName: g.fundName,
      amount: g.amount,
      currency: g.currency,
      frequency: g.frequency,
    })),
  };
}

/**
 * deleteUserAccount() plus the financial detail the caller reports back.
 *
 * Order matters:
 *  1. eligibility (sole owner) — nothing is changed when this blocks;
 *  2. the person's own recurring gifts are cancelled at the payment provider
 *     (see recurring-account-deletion.ts). If ANY cannot be confirmed
 *     cancelled, deletion stops here with RECURRING_CANCELLATION_FAILED: the
 *     account stays intact so the person can still sign in, see the gift and
 *     retry — rather than being told "deleted" while a card keeps being
 *     charged with no login left to stop it. Gifts already cancelled stay
 *     cancelled; a retry only does the remaining work;
 *  3. only then is the account anonymized.
 */
export async function deleteUserAccountDetailed(input: {
  userId: string;
  reason?: string | null;
}): Promise<AccountDeletionOutcome> {
  const user = await prisma.user.findUnique({ where: { id: input.userId }, select: { id: true, deletedAt: true } });
  if (!user) {
    // Deleting a user that doesn't exist at all is the same observable
    // outcome as deleting one that's already gone — never a distinct error
    // that could leak account existence to a caller that shouldn't know.
    return { outcome: "ALREADY_DELETED", cancelledRecurringGifts: [] };
  }
  if (user.deletedAt) return { outcome: "ALREADY_DELETED", cancelledRecurringGifts: [] };

  const refuseSoleOwner = (blockedByOrganizations: { id: string; name: string }[]) => {
    if (blockedByOrganizations.length === 0) return;
    throw new AccountDeletionError(
      `You're the only owner of ${blockedByOrganizations.length === 1 ? "an organization" : "organizations"} (${blockedByOrganizations.map((o) => o.name).join(", ")}). To transfer ownership, sign in to the web portal, open Settings → Users and give another person the Owner role; then return to this page and confirm again — nothing has been deleted and your link is still valid until it expires. If nobody else can take over, or you want the organization closed, contact ${SUPPORT_EMAIL}.`,
      { code: "SOLE_ORG_OWNER", status: 409, blockedByOrganizations }
    );
  };
  refuseSoleOwner(await findSoleOwnerOrganizations(input.userId));

  const { cancelRecurringGiftsForAccountDeletion } = await import("@/lib/giving/recurring-account-deletion");
  const recurring = await cancelRecurringGiftsForAccountDeletion(input.userId);
  if (recurring.failed.length > 0) {
    console.error(
      JSON.stringify({
        event: "ACCOUNT_DELETION_BLOCKED_RECURRING_CANCEL_FAILED",
        userId: input.userId,
        failed: recurring.failed.length,
        cancelled: recurring.cancelled.length,
        at: new Date().toISOString(),
      })
    );
    // The gift's state at Stripe could not be established reliably: the
    // deletion is put on hold for review instead of finishing, and nothing
    // is deleted, anonymized or marked cancelled.
    const { classifyDeletionFailure, holdDeletionForReview, HOLD_EXPLANATION } = await import("@/lib/account-deletion-review");
    const issues = recurring.failed.map((g) => ({
      scheduleId: g.scheduleId,
      organizationId: g.organizationId,
      organizationName: g.organizationName,
      fundName: g.fundName,
      category: classifyDeletionFailure(g.reason),
      reason: g.reason,
    }));
    await holdDeletionForReview(input.userId, issues);
    const why = issues.map((i) => `${i.fundName} (${i.organizationName}): ${HOLD_EXPLANATION[i.category]}`).join("; ");
    throw new AccountDeletionError(
      `Your account deletion is on hold and nothing has been deleted. We could not confirm that your recurring gift${issues.length === 1 ? " has" : "s have"} stopped — ${why}. ${issues.length === 1 ? "That gift is" : "Those gifts are"} not marked as cancelled. Our support team has been asked to review this. You can try again later with the same link, and you can contact ${SUPPORT_EMAIL} for help.`,
      {
        code: "DELETION_PENDING_RESOLUTION",
        status: 409,
        failedRecurringGifts: recurring.failed.map((g) => ({ organizationName: g.organizationName, fundName: g.fundName })),
      }
    );
  }
  const cancelledRecurringGifts: CancelledRecurringGift[] = recurring.cancelled
    .filter((g) => g.status !== "PENDING_SETUP")
    .map((g) => ({
      organizationName: g.organizationName,
      fundName: g.fundName,
      amount: g.amount,
      currency: g.currency,
      frequency: g.frequency,
    }));

  // Random, never-valid-as-a-real-hash placeholder — not derived from
  // anything guessable, and bcrypt.compare against it can never succeed for
  // any input since it isn't a bcrypt hash at all.
  const unusablePasswordHash = `deleted:${crypto.randomBytes(32).toString("hex")}`;

  await prisma.$transaction(async (tx) => {
    refuseSoleOwner(await findSoleOwnerOrganizations(input.userId, tx, true));
    await tx.organizationMembership.deleteMany({ where: { userId: input.userId } });
    await tx.mfaChallengeToken.deleteMany({ where: { userId: input.userId } });
    await tx.accountVerificationToken.deleteMany({ where: { userId: input.userId } });
    await tx.mobileDeviceToken.deleteMany({ where: { userId: input.userId } });
    await tx.savedFilter.deleteMany({ where: { userId: input.userId } });
    await tx.platformAccess.deleteMany({ where: { userId: input.userId } });

    await tx.orgMember.updateMany({ where: { userId: input.userId }, data: { userId: null } });
    await tx.ptaHouseholdAdult.updateMany({ where: { userId: input.userId }, data: { userId: null } });

    await tx.user.update({
      where: { id: input.userId },
      data: {
        email: anonymizedEmail(input.userId),
        displayName: null,
        phone: null,
        phoneVerified: false,
        emailVerified: false,
        passwordHash: unusablePasswordHash,
        mfaEnabled: false,
        mfaSecret: null,
        mfaBackupCodes: [],
        mobileTokenVersion: { increment: 1 },
        deletedAt: new Date(),
      },
    });
  });

  // Structured, PII-free observability line — id only, never the email or
  // any other personal field (which are gone from this row by this point
  // anyway, but the discipline matters regardless of ordering).
  console.log(
    JSON.stringify({
      event: "ACCOUNT_DELETED",
      userId: input.userId,
      recurringGiftsCancelled: recurring.cancelled.length,
      at: new Date().toISOString(),
    })
  );
  try {
    const { completeDeletionReview } = await import("@/lib/account-deletion-review");
    await completeDeletionReview(input.userId);
  } catch (error) {
    console.error(JSON.stringify({ event: "ACCOUNT_DELETION_REVIEW_CLOSE_FAILED", error: String(error) }));
  }
  return { outcome: "DELETED", cancelledRecurringGifts };
}
