-- Billing e-mails after a failed renewal (additive only).
DO $$ BEGIN
  CREATE TYPE "BillingNoticeKind" AS ENUM ('PAYMENT_FAILED', 'REMINDER_DAY_3', 'FINAL_REMINDER_DAY_6', 'GRACE_EXPIRED', 'PAYMENT_RECOVERED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE "BillingNoticeStatus" AS ENUM ('PENDING', 'SENT', 'CANCELLED', 'SKIPPED', 'FAILED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "BillingNotice" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "paymentFailedAt" TIMESTAMP(3) NOT NULL,
    "kind" "BillingNoticeKind" NOT NULL,
    "status" "BillingNoticeStatus" NOT NULL DEFAULT 'PENDING',
    "dueAt" TIMESTAMP(3) NOT NULL,
    "graceEndsAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "deliveredTo" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "recipientCount" INTEGER NOT NULL DEFAULT 0,
    "sentAt" TIMESTAMP(3),
    "closedReason" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BillingNotice_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "BillingNotice_subscriptionId_paymentFailedAt_kind_key" ON "BillingNotice"("subscriptionId", "paymentFailedAt", "kind");
CREATE INDEX IF NOT EXISTS "BillingNotice_status_dueAt_idx" ON "BillingNotice"("status", "dueAt");
CREATE INDEX IF NOT EXISTS "BillingNotice_organizationId_idx" ON "BillingNotice"("organizationId");

DO $$ BEGIN
  ALTER TABLE "BillingNotice" ADD CONSTRAINT "BillingNotice_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "BillingNotice" ADD CONSTRAINT "BillingNotice_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
