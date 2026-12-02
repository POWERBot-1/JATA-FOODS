-- Phase 27B: immutable procurement review decisions.
-- Source-only migration; CI applies this only to its disposable PostgreSQL database.
ALTER TYPE "BuyerQuoteOfferSelectionStatus" ADD VALUE IF NOT EXISTS 'APPROVED';
ALTER TYPE "BuyerQuoteOfferSelectionStatus" ADD VALUE IF NOT EXISTS 'REJECTED';
CREATE TYPE "ProcurementReviewDecisionType" AS ENUM ('APPROVED', 'REJECTED');
CREATE TABLE "ProcurementReviewDecision" (
  "id" TEXT NOT NULL,
  "decisionNumber" TEXT NOT NULL,
  "selectionId" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "offerId" TEXT NOT NULL,
  "reviewerStaffUserId" TEXT NOT NULL,
  "decision" "ProcurementReviewDecisionType" NOT NULL,
  "reasonCode" TEXT NOT NULL,
  "explanation" TEXT,
  "snapshotHash" TEXT NOT NULL,
  "policyVersion" TEXT NOT NULL,
  "reviewerSessionId" TEXT NOT NULL,
  "mfaVerifiedAt" TIMESTAMP(3) NOT NULL,
  "decidedAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProcurementReviewDecision_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ProcurementReviewDecision_decisionNumber_key" ON "ProcurementReviewDecision"("decisionNumber");
CREATE UNIQUE INDEX "ProcurementReviewDecision_selectionId_key" ON "ProcurementReviewDecision"("selectionId");
CREATE INDEX "ProcurementReviewDecision_reviewerStaffUserId_decidedAt_idx" ON "ProcurementReviewDecision"("reviewerStaffUserId", "decidedAt");
CREATE INDEX "ProcurementReviewDecision_requestId_offerId_idx" ON "ProcurementReviewDecision"("requestId", "offerId");
CREATE UNIQUE INDEX "BuyerQuoteOfferSelection_id_requestId_offerId_key" ON "BuyerQuoteOfferSelection"("id", "requestId", "offerId");
CREATE UNIQUE INDEX "ProcurementReviewDecision_selectionId_requestId_offerId_key"
  ON "ProcurementReviewDecision"("selectionId", "requestId", "offerId");
ALTER TABLE "ProcurementReviewDecision" ADD CONSTRAINT "ProcurementReviewDecision_selectionId_requestId_offerId_fkey"
  FOREIGN KEY ("selectionId", "requestId", "offerId")
  REFERENCES "BuyerQuoteOfferSelection"("id", "requestId", "offerId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProcurementReviewDecision" ADD CONSTRAINT "ProcurementReviewDecision_reviewerStaffUserId_fkey" FOREIGN KEY ("reviewerStaffUserId") REFERENCES "StaffUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
