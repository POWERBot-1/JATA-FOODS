CREATE TYPE "BuyerQuoteRequestStatus" AS ENUM ('SUBMITTED', 'UNDER_REVIEW', 'QUOTED', 'WITHDRAWN', 'CLOSED');

CREATE TABLE "BuyerQuoteRequest" (
  "id" TEXT NOT NULL,
  "requestNumber" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "buyerId" TEXT NOT NULL,
  "principalId" TEXT NOT NULL,
  "membershipId" TEXT NOT NULL,
  "cartId" TEXT NOT NULL,
  "cartVersion" INTEGER NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "status" "BuyerQuoteRequestStatus" NOT NULL DEFAULT 'SUBMITTED',
  "currency" TEXT NOT NULL DEFAULT 'KES',
  "observedSubtotal" DECIMAL(12,2) NOT NULL,
  "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BuyerQuoteRequest_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BuyerQuoteRequestLine" (
  "id" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "productId" TEXT NOT NULL,
  "productName" TEXT NOT NULL,
  "productSku" TEXT NOT NULL,
  "baseUnit" TEXT NOT NULL,
  "quantity" DECIMAL(12,3) NOT NULL,
  "observedUnitPrice" DECIMAL(12,2) NOT NULL,
  "observedLineTotal" DECIMAL(12,2) NOT NULL,
  "minimumQty" DECIMAL(12,3) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'KES',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BuyerQuoteRequestLine_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BuyerQuoteRequest_requestNumber_key" ON "BuyerQuoteRequest"("requestNumber");
CREATE UNIQUE INDEX "BuyerQuoteRequest_tenantId_principalId_idempotencyKey_key" ON "BuyerQuoteRequest"("tenantId", "principalId", "idempotencyKey");
CREATE INDEX "BuyerQuoteRequest_buyerId_status_createdAt_idx" ON "BuyerQuoteRequest"("buyerId", "status", "createdAt");
CREATE INDEX "BuyerQuoteRequest_principalId_createdAt_idx" ON "BuyerQuoteRequest"("principalId", "createdAt");
CREATE INDEX "BuyerQuoteRequest_cartId_cartVersion_idx" ON "BuyerQuoteRequest"("cartId", "cartVersion");
CREATE INDEX "BuyerQuoteRequestLine_requestId_idx" ON "BuyerQuoteRequestLine"("requestId");
CREATE INDEX "BuyerQuoteRequestLine_productId_idx" ON "BuyerQuoteRequestLine"("productId");

ALTER TABLE "BuyerQuoteRequest" ADD CONSTRAINT "BuyerQuoteRequest_tenantId_buyerId_fkey"
  FOREIGN KEY ("tenantId", "buyerId") REFERENCES "CommerceTenant"("id", "buyerId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BuyerQuoteRequest" ADD CONSTRAINT "BuyerQuoteRequest_buyerId_fkey"
  FOREIGN KEY ("buyerId") REFERENCES "Buyer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BuyerQuoteRequest" ADD CONSTRAINT "BuyerQuoteRequest_principalId_fkey"
  FOREIGN KEY ("principalId") REFERENCES "CommercePrincipal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BuyerQuoteRequest" ADD CONSTRAINT "BuyerQuoteRequest_membershipId_fkey"
  FOREIGN KEY ("membershipId") REFERENCES "BuyerMembership"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BuyerQuoteRequest" ADD CONSTRAINT "BuyerQuoteRequest_cartId_fkey"
  FOREIGN KEY ("cartId") REFERENCES "BuyerCart"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BuyerQuoteRequestLine" ADD CONSTRAINT "BuyerQuoteRequestLine_requestId_fkey"
  FOREIGN KEY ("requestId") REFERENCES "BuyerQuoteRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BuyerQuoteRequestLine" ADD CONSTRAINT "BuyerQuoteRequestLine_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
