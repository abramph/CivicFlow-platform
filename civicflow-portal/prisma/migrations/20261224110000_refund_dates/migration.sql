-- The day money went back, so that a refund counts in the period in which it
-- happened. Only new columns; no amount, date or status that exists is changed.
ALTER TABLE "ContributionRefundEvent" ADD COLUMN "refundedOn" TIMESTAMP(3), ADD COLUMN "failedOn" TIMESTAMP(3);
ALTER TABLE "Contribution" ADD COLUMN "disputeLostOn" TIMESTAMP(3);

-- Disputes lost before this column existed: the audit trail knows when.
UPDATE "Contribution" c SET "disputeLostOn" = a."at"
FROM (
  SELECT "resourceId", min("createdAt") AS "at" FROM "AuditEvent"
  WHERE "action" = 'giving.dispute_status_changed' AND "after"->>'disputeStatus' = 'lost' GROUP BY "resourceId"
) a
WHERE c."id" = a."resourceId" AND c."providerDisputeStatus" = 'lost';
