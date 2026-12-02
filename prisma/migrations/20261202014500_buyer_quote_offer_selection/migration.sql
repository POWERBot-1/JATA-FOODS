CREATE TYPE "BuyerQuoteOfferSelectionStatus" AS ENUM ('PENDING_REVIEW');

CREATE TABLE "BuyerQuoteOfferSelection" (
  "id" TEXT NOT NULL,
  "selectionNumber" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "offerId" TEXT NOT NULL,
  "principalId" TEXT NOT NULL,
  "membershipId" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "buyerId" TEXT NOT NULL,
  "status" "BuyerQuoteOfferSelectionStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
  "currency" TEXT NOT NULL DEFAULT 'KES',
  "subtotal" DECIMAL(12,2) NOT NULL,
  "selectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BuyerQuoteOfferSelection_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BuyerQuoteOfferSelection_selectionNumber_key" ON "BuyerQuoteOfferSelection"("selectionNumber");
CREATE UNIQUE INDEX "BuyerQuoteOfferSelection_requestId_key" ON "BuyerQuoteOfferSelection"("requestId");
CREATE UNIQUE INDEX "BuyerQuoteOfferSelection_offerId_key" ON "BuyerQuoteOfferSelection"("offerId");
CREATE INDEX "BuyerQuoteOfferSelection_tenantId_buyerId_status_selectedAt_idx"
  ON "BuyerQuoteOfferSelection"("tenantId", "buyerId", "status", "selectedAt");
CREATE INDEX "BuyerQuoteOfferSelection_principalId_selectedAt_idx"
  ON "BuyerQuoteOfferSelection"("principalId", "selectedAt");

ALTER TABLE "BuyerQuoteOfferSelection" ADD CONSTRAINT "BuyerQuoteOfferSelection_requestId_fkey"
  FOREIGN KEY ("requestId") REFERENCES "BuyerQuoteRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BuyerQuoteOfferSelection" ADD CONSTRAINT "BuyerQuoteOfferSelection_offerId_fkey"
  FOREIGN KEY ("offerId") REFERENCES "SupplierQuoteOffer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
