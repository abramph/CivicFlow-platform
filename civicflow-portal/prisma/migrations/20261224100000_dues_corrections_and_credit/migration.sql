-- Dues corrections, the account's credit and dues receipts. Only additions:
-- no existing row is read or changed.

-- CreateEnum
CREATE TYPE "DuesCorrectionKind" AS ENUM ('REVERSAL', 'REFUND', 'DISPUTE');

-- CreateEnum
CREATE TYPE "DuesAllocationKind" AS ENUM ('PAYMENT', 'CREDIT_APPLIED', 'EXCESS_RELEASED', 'CORRECTION', 'CORRECTION_WITHDRAWN');

-- AlterTable
ALTER TABLE "DuesPayment" ADD COLUMN     "allocationsRecorded" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "providerDisputeStatus" TEXT,
ADD COLUMN     "providerPaymentIntentId" TEXT,
ADD COLUMN     "returnedAmount" DECIMAL(12,2) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "DuesPaymentCorrection" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "duesPaymentId" TEXT NOT NULL,
    "kind" "DuesCorrectionKind" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "effectiveDate" TIMESTAMP(3) NOT NULL,
    "method" "DuesPaymentMethod",
    "reference" TEXT,
    "createdByUserId" TEXT,
    "createdByEmail" TEXT,
    "requestKey" TEXT,
    "providerObjectId" TEXT,
    "replacementPaymentId" TEXT,
    "withdrawnAt" TIMESTAMP(3),
    "withdrawnReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DuesPaymentCorrection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DuesPaymentAllocation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "duesPaymentId" TEXT NOT NULL,
    "duesChargeId" TEXT NOT NULL,
    "kind" "DuesAllocationKind" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "correctionId" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DuesPaymentAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DuesReceipt" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "duesPaymentId" TEXT NOT NULL,
    "receiptNumber" TEXT NOT NULL,
    "deliveryStatus" "ReceiptDeliveryStatus" NOT NULL DEFAULT 'NOT_SENT',
    "deliveredAt" TIMESTAMP(3),
    "errorMessage" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DuesReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DuesPaymentCorrection_requestKey_key" ON "DuesPaymentCorrection"("requestKey");

-- CreateIndex
CREATE UNIQUE INDEX "DuesPaymentCorrection_providerObjectId_key" ON "DuesPaymentCorrection"("providerObjectId");

-- CreateIndex
CREATE UNIQUE INDEX "DuesPaymentCorrection_replacementPaymentId_key" ON "DuesPaymentCorrection"("replacementPaymentId");

-- CreateIndex
CREATE INDEX "DuesPaymentCorrection_organizationId_createdAt_idx" ON "DuesPaymentCorrection"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "DuesPaymentCorrection_memberId_idx" ON "DuesPaymentCorrection"("memberId");

-- CreateIndex
CREATE INDEX "DuesPaymentCorrection_duesPaymentId_idx" ON "DuesPaymentCorrection"("duesPaymentId");

-- CreateIndex
CREATE INDEX "DuesPaymentAllocation_organizationId_idx" ON "DuesPaymentAllocation"("organizationId");

-- CreateIndex
CREATE INDEX "DuesPaymentAllocation_memberId_idx" ON "DuesPaymentAllocation"("memberId");

-- CreateIndex
CREATE INDEX "DuesPaymentAllocation_duesPaymentId_idx" ON "DuesPaymentAllocation"("duesPaymentId");

-- CreateIndex
CREATE INDEX "DuesPaymentAllocation_duesChargeId_idx" ON "DuesPaymentAllocation"("duesChargeId");

-- CreateIndex
CREATE INDEX "DuesPaymentAllocation_correctionId_idx" ON "DuesPaymentAllocation"("correctionId");

-- CreateIndex
CREATE UNIQUE INDEX "DuesReceipt_duesPaymentId_key" ON "DuesReceipt"("duesPaymentId");

-- CreateIndex
CREATE INDEX "DuesReceipt_memberId_idx" ON "DuesReceipt"("memberId");

-- CreateIndex
CREATE UNIQUE INDEX "DuesReceipt_organizationId_receiptNumber_key" ON "DuesReceipt"("organizationId", "receiptNumber");

-- CreateIndex
CREATE INDEX "DuesPayment_providerPaymentIntentId_idx" ON "DuesPayment"("providerPaymentIntentId");

-- AddForeignKey
ALTER TABLE "DuesPaymentCorrection" ADD CONSTRAINT "DuesPaymentCorrection_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DuesPaymentCorrection" ADD CONSTRAINT "DuesPaymentCorrection_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "OrgMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DuesPaymentCorrection" ADD CONSTRAINT "DuesPaymentCorrection_duesPaymentId_fkey" FOREIGN KEY ("duesPaymentId") REFERENCES "DuesPayment"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "DuesPaymentCorrection" ADD CONSTRAINT "DuesPaymentCorrection_replacementPaymentId_fkey" FOREIGN KEY ("replacementPaymentId") REFERENCES "DuesPayment"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "DuesPaymentAllocation" ADD CONSTRAINT "DuesPaymentAllocation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DuesPaymentAllocation" ADD CONSTRAINT "DuesPaymentAllocation_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "OrgMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DuesPaymentAllocation" ADD CONSTRAINT "DuesPaymentAllocation_duesPaymentId_fkey" FOREIGN KEY ("duesPaymentId") REFERENCES "DuesPayment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DuesPaymentAllocation" ADD CONSTRAINT "DuesPaymentAllocation_duesChargeId_fkey" FOREIGN KEY ("duesChargeId") REFERENCES "DuesCharge"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DuesPaymentAllocation" ADD CONSTRAINT "DuesPaymentAllocation_correctionId_fkey" FOREIGN KEY ("correctionId") REFERENCES "DuesPaymentCorrection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DuesReceipt" ADD CONSTRAINT "DuesReceipt_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DuesReceipt" ADD CONSTRAINT "DuesReceipt_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "OrgMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DuesReceipt" ADD CONSTRAINT "DuesReceipt_duesPaymentId_fkey" FOREIGN KEY ("duesPaymentId") REFERENCES "DuesPayment"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Never more than the payment, whatever the application does. NOT VALID skips
-- reading the existing rows (they all hold the default 0); new writes are checked.
ALTER TABLE "DuesPayment" ADD CONSTRAINT "DuesPayment_returnedAmount_check"
    CHECK ("returnedAmount" = 0 OR ("returnedAmount" > 0 AND "returnedAmount" <= "amount")) NOT VALID;

ALTER TABLE "DuesPaymentCorrection" ADD CONSTRAINT "DuesPaymentCorrection_amount_check" CHECK ("amount" > 0);
