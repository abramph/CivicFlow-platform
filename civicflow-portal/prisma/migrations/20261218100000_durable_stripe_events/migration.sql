-- Durable Stripe events (payment faults 1 and 3): every event is remembered as
-- processing, processed, failed or needing review, and a payment recorded from
-- Stripe leaves a marker so that processing the event again records nothing.
--
-- Additive only: a new type, a new table, and new columns that are nullable or
-- have a constant default. No existing row is rewritten and nothing is
-- dropped, so the previous version keeps working against this schema and can
-- be rolled back to without a database change.
--
-- Written so that it can run where the unreleased integration branch's
-- migration 20261215120000 has already added the same Stripe parts (staging):
-- every statement checks first.

DO $$ BEGIN
  CREATE TYPE "StripeWebhookEventStatus" AS ENUM ('PROCESSING', 'PROCESSED', 'FAILED', 'NEEDS_REVIEW');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "StripeWebhookEvent"
  ADD COLUMN IF NOT EXISTS "attempts" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "claimToken" TEXT,
  ADD COLUMN IF NOT EXISTS "eventCreatedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lastError" TEXT,
  ADD COLUMN IF NOT EXISTS "leaseExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'platform',
  ADD COLUMN IF NOT EXISTS "status" "StripeWebhookEventStatus" NOT NULL DEFAULT 'PROCESSED',
  ADD COLUMN IF NOT EXISTS "stripeAccountId" TEXT,
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN IF NOT EXISTS "organizationId" TEXT,
  ADD COLUMN IF NOT EXISTS "resolvedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "resolvedByUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "resolutionNote" TEXT;

ALTER TABLE "Subscription" ADD COLUMN IF NOT EXISTS "stripeSyncedAt" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "StripeProcessedEffect" (
    "key" TEXT NOT NULL,
    "stripeEventId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StripeProcessedEffect_pkey" PRIMARY KEY ("key")
);

CREATE INDEX IF NOT EXISTS "StripeWebhookEvent_status_updatedAt_idx" ON "StripeWebhookEvent"("status", "updatedAt");
CREATE INDEX IF NOT EXISTS "StripeWebhookEvent_organizationId_status_idx" ON "StripeWebhookEvent"("organizationId", "status");
