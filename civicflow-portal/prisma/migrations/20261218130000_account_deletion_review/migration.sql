-- Additive: a review record for account deletions put on hold.
CREATE TYPE "AccountDeletionReviewStatus" AS ENUM ('PENDING_RESOLUTION', 'RESOLVED', 'COMPLETED');

CREATE TABLE "AccountDeletionReview" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" "AccountDeletionReviewStatus" NOT NULL DEFAULT 'PENDING_RESOLUTION',
    "issues" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "firstRequestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "resolvedByUserId" TEXT,
    "resolutionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountDeletionReview_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AccountDeletionReview_userId_key" ON "AccountDeletionReview"("userId");
CREATE INDEX "AccountDeletionReview_status_lastAttemptAt_idx" ON "AccountDeletionReview"("status", "lastAttemptAt");
