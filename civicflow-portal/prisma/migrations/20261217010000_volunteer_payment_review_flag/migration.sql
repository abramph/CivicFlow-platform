-- A payment that arrived but needs an officer's decision. Adds a value; changes no rows.
ALTER TYPE "PtaVolunteerReviewFlagType" ADD VALUE IF NOT EXISTS 'PAYMENT_NEEDS_REVIEW';
