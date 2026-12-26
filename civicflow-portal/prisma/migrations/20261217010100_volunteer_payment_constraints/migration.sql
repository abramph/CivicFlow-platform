-- One Stripe payment can be recorded for one purchase or charge only, and a
-- refund can't be larger than what was paid. Changes no rows. If existing
-- rows broke a rule, this would stop without changing anything.
CREATE UNIQUE INDEX "PtaVolunteerBuyoutPurchase_providerPaymentIntentId_key" ON "PtaVolunteerBuyoutPurchase"("providerPaymentIntentId");
CREATE UNIQUE INDEX "PtaVolunteerAssessmentCharge_providerPaymentIntentId_key" ON "PtaVolunteerAssessmentCharge"("providerPaymentIntentId");
ALTER TABLE "PtaVolunteerBuyoutPurchase"
  ADD CONSTRAINT "PtaVolunteerBuyoutPurchase_refund_within_payment"
  CHECK ("refundedAmountCents" BETWEEN 0 AND "totalCents" AND "refundedMinutes" BETWEEN 0 AND "hoursElectedMinutes");
