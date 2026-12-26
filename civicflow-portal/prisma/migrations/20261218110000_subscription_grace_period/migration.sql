-- Seven days of grace after a failed renewal. Two nullable columns; no row is
-- changed. The previous version ignores them.
ALTER TABLE "Subscription" ADD COLUMN IF NOT EXISTS "paymentFailedAt" TIMESTAMP(3);
ALTER TABLE "Subscription" ADD COLUMN IF NOT EXISTS "graceEndsAt" TIMESTAMP(3);
