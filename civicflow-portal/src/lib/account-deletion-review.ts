import { prisma } from "@/lib/prisma";

/**
 * Why a recurring gift's subscription could not be confirmed stopped during
 * account deletion. "Confirmed nonexistent" is not here: Stripe saying the
 * subscription does not exist, asked on the organization's own verified
 * account, is a reliable answer and deletion goes ahead (that case never
 * reaches this file). Everything else puts the deletion on hold for review.
 */
export type DeletionHoldCategory =
  | "INCORRECT_ACCOUNT"
  | "DISCONNECTED_ACCOUNT"
  | "INSUFFICIENT_PERMISSIONS"
  | "TEMPORARY_FAILURE"
  | "PENDING_CREATION"
  | "UNRESOLVED_PAYMENT";

const DISCONNECTED = ["account_invalid", "account_closed", "account_deauthorized", "oauth", "no_connected_account"];
const PERMISSION = ["StripePermissionError", "permission", "secret_key_required", "http_403", "StripeAuthenticationError", "http_401", "api_key_expired"];

function codeCategory(code: string): DeletionHoldCategory {
  if (DISCONNECTED.some((c) => code.includes(c))) return "DISCONNECTED_ACCOUNT";
  if (PERMISSION.some((c) => code.includes(c))) return "INSUFFICIENT_PERMISSIONS";
  return "TEMPORARY_FAILURE";
}

/** Maps a failure reason from recurring-account-deletion.ts to a category. */
export function classifyDeletionFailure(reason: string): DeletionHoldCategory {
  if (reason === "account_not_this_organizations") return "INCORRECT_ACCOUNT";
  if (reason.startsWith("setup_not_checked:")) return "PENDING_CREATION";
  if (reason === "renewal_invoices_not_stopped" || reason.startsWith("unexpected_status:")) return "UNRESOLVED_PAYMENT";
  const code = reason.replace(/^(provider_unavailable|cancel_failed):/, "");
  return codeCategory(code);
}

/** Plain words for the person, per category. */
export const HOLD_EXPLANATION: Record<DeletionHoldCategory, string> = {
  INCORRECT_ACCOUNT: "the gift is recorded against a payment account that does not belong to the organization, so we cannot confirm it has stopped",
  DISCONNECTED_ACCOUNT: "the organization's payment account is no longer connected, so we cannot confirm the gift has stopped",
  INSUFFICIENT_PERMISSIONS: "we do not currently have permission to check this gift with the payment provider",
  TEMPORARY_FAILURE: "the payment provider could not be reached",
  PENDING_CREATION: "the gift was still being set up and we could not confirm whether it has started",
  UNRESOLVED_PAYMENT: "a payment for the gift is still being processed",
};

export type DeletionHoldIssue = {
  scheduleId: string;
  organizationId: string;
  organizationName: string;
  fundName: string;
  category: DeletionHoldCategory;
  reason: string;
};

/**
 * Records (or updates) the person's deletion as pending resolution. Nothing
 * else changes: the account stays as it is and every gift keeps its status.
 */
export async function holdDeletionForReview(userId: string, issues: DeletionHoldIssue[]) {
  const now = new Date();
  const review = await prisma.accountDeletionReview.upsert({
    where: { userId },
    create: { userId, issues, lastAttemptAt: now },
    update: {
      issues,
      status: "PENDING_RESOLUTION",
      attempts: { increment: 1 },
      lastAttemptAt: now,
      resolvedAt: null,
      resolvedByUserId: null,
      resolutionNote: null,
    },
  });
  try {
    const { createAuditEvent } = await import("@/lib/audit");
    for (const orgId of new Set(issues.map((i) => i.organizationId))) {
      await createAuditEvent({
        organizationId: orgId,
        actorUserId: userId,
        action: "account.deletion_pending_resolution",
        entityType: "account_deletion_review",
        entityId: review.id,
        metadata: {
          categories: [...new Set(issues.filter((i) => i.organizationId === orgId).map((i) => i.category))].join(","),
          attempts: review.attempts,
        },
      });
    }
  } catch (error) {
    console.error(JSON.stringify({ event: "ACCOUNT_DELETION_REVIEW_AUDIT_FAILED", reviewId: review.id, error: String(error) }));
  }
  console.error(JSON.stringify({ event: "ACCOUNT_DELETION_PENDING_RESOLUTION", reviewId: review.id, issues: issues.length }));
  return review;
}

/** A later successful deletion closes any open review of that person. */
export async function completeDeletionReview(userId: string) {
  await prisma.accountDeletionReview.updateMany({
    where: { userId, status: { not: "COMPLETED" } },
    data: { status: "COMPLETED", resolvedAt: new Date() },
  });
}

export async function getDeletionReview(userId: string) {
  return prisma.accountDeletionReview.findUnique({ where: { userId } });
}

export async function listDeletionReviews(status: "PENDING_RESOLUTION" | "RESOLVED" | "COMPLETED", take = 50) {
  return prisma.accountDeletionReview.findMany({ where: { status }, orderBy: { lastAttemptAt: "desc" }, take });
}

/**
 * A platform administrator records how a held deletion was dealt with. It
 * needs an explanation and changes nothing else: it does not cancel or mark
 * any gift, and it does not delete the account (the person confirms again,
 * which re-checks every gift at Stripe).
 */
export async function resolveDeletionReview(input: { reviewId: string; actorUserId: string; note: string }) {
  const note = input.note.trim();
  if (note.length < 10) throw new Error("Explain how this was dealt with (at least 10 characters).");
  const updated = await prisma.accountDeletionReview.updateMany({
    where: { id: input.reviewId, status: "PENDING_RESOLUTION" },
    data: { status: "RESOLVED", resolvedAt: new Date(), resolvedByUserId: input.actorUserId, resolutionNote: note },
  });
  if (updated.count === 0) throw new Error("This review is no longer pending.");
  const review = await prisma.accountDeletionReview.findUniqueOrThrow({ where: { id: input.reviewId } });
  const { createAuditEvent } = await import("@/lib/audit");
  const orgIds = new Set(((review.issues as DeletionHoldIssue[] | null) ?? []).map((i) => i.organizationId));
  for (const orgId of orgIds) {
    await createAuditEvent({
      organizationId: orgId,
      actorUserId: input.actorUserId,
      action: "account.deletion_review_resolved",
      entityType: "account_deletion_review",
      entityId: review.id,
      metadata: { note },
    });
  }
  return review;
}
