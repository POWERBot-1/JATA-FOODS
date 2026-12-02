CREATE TYPE "SupplierQuoteOfferStatus" AS ENUM ('SUBMITTED', 'WITHDRAWN', 'EXPIRED');

CREATE TABLE "SupplierQuoteOffer" (
  "id" TEXT NOT NULL,
  "offerNumber" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "supplierId" TEXT NOT NULL,
  "status" "SupplierQuoteOfferStatus" NOT NULL DEFAULT 'SUBMITTED',
  "currency" TEXT NOT NULL DEFAULT 'KES',
  "subtotal" DECIMAL(12,2) NOT NULL,
  "validUntil" TIMESTAMP(3) NOT NULL,
  "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SupplierQuoteOffer_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SupplierQuoteOfferLine" (
  "id" TEXT NOT NULL,
  "offerId" TEXT NOT NULL,
  "supplierProductId" TEXT NOT NULL,
  "productId" TEXT NOT NULL,
  "productName" TEXT NOT NULL,
  "productSku" TEXT NOT NULL,
  "baseUnit" TEXT NOT NULL,
  "quantity" DECIMAL(12,3) NOT NULL,
  "unitPrice" DECIMAL(12,2) NOT NULL,
  "lineTotal" DECIMAL(12,2) NOT NULL,
  "minimumOrderQty" DECIMAL(12,3) NOT NULL,
  "availableQuantity" DECIMAL(12,3) NOT NULL,
  "leadTimeHours" INTEGER,
  "currency" TEXT NOT NULL DEFAULT 'KES',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SupplierQuoteOfferLine_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SupplierQuoteOffer_offerNumber_key" ON "SupplierQuoteOffer"("offerNumber");
CREATE UNIQUE INDEX "SupplierQuoteOffer_requestId_supplierId_key" ON "SupplierQuoteOffer"("requestId", "supplierId");
CREATE INDEX "SupplierQuoteOffer_supplierId_status_submittedAt_idx" ON "SupplierQuoteOffer"("supplierId", "status", "submittedAt");
CREATE INDEX "SupplierQuoteOffer_requestId_status_idx" ON "SupplierQuoteOffer"("requestId", "status");
CREATE UNIQUE INDEX "SupplierQuoteOfferLine_offerId_productId_key" ON "SupplierQuoteOfferLine"("offerId", "productId");
CREATE INDEX "SupplierQuoteOfferLine_productId_idx" ON "SupplierQuoteOfferLine"("productId");
CREATE INDEX "SupplierQuoteOfferLine_supplierProductId_idx" ON "SupplierQuoteOfferLine"("supplierProductId");

ALTER TABLE "SupplierQuoteOffer" ADD CONSTRAINT "SupplierQuoteOffer_requestId_fkey"
  FOREIGN KEY ("requestId") REFERENCES "BuyerQuoteRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SupplierQuoteOffer" ADD CONSTRAINT "SupplierQuoteOffer_supplierId_fkey"
  FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SupplierQuoteOfferLine" ADD CONSTRAINT "SupplierQuoteOfferLine_offerId_fkey"
  FOREIGN KEY ("offerId") REFERENCES "SupplierQuoteOffer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SupplierQuoteOfferLine" ADD CONSTRAINT "SupplierQuoteOfferLine_supplierProductId_fkey"
  FOREIGN KEY ("supplierProductId") REFERENCES "SupplierProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SupplierQuoteOfferLine" ADD CONSTRAINT "SupplierQuoteOfferLine_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
