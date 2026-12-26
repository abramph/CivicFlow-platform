-- Additive: officers' answers about volunteer payments Stripe can't confirm, held for a second officer's approval.
-- CreateEnum
CREATE TYPE "PtaVolunteerPaymentResolutionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'SUPERSEDED');

-- CreateTable
CREATE TABLE "PtaVolunteerPaymentResolution" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "requirementPeriodId" TEXT NOT NULL,
    "householdId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "targetKind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "details" JSONB NOT NULL,
    "evidence" TEXT NOT NULL,
    "explanation" TEXT NOT NULL,
    "status" "PtaVolunteerPaymentResolutionStatus" NOT NULL DEFAULT 'PENDING',
    "initiatedByUserId" TEXT NOT NULL,
    "decidedByUserId" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNotes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PtaVolunteerPaymentResolution_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PtaVolunteerPaymentResolution_organizationId_requirementPer_idx" ON "PtaVolunteerPaymentResolution"("organizationId", "requirementPeriodId", "status");

-- CreateIndex
CREATE INDEX "PtaVolunteerPaymentResolution_organizationId_targetId_idx" ON "PtaVolunteerPaymentResolution"("organizationId", "targetId");

-- AddForeignKey
ALTER TABLE "PtaVolunteerPaymentResolution" ADD CONSTRAINT "PtaVolunteerPaymentResolution_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PtaVolunteerPaymentResolution" ADD CONSTRAINT "PtaVolunteerPaymentResolution_requirementPeriodId_fkey" FOREIGN KEY ("requirementPeriodId") REFERENCES "PtaVolunteerRequirementPeriod"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PtaVolunteerPaymentResolution" ADD CONSTRAINT "PtaVolunteerPaymentResolution_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "PtaHousehold"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- At most one answer waiting for approval per payment or refund.
CREATE UNIQUE INDEX "PtaVolunteerPaymentResolution_one_pending_key" ON "PtaVolunteerPaymentResolution"("organizationId", "action", "targetId") WHERE "status" = 'PENDING';
