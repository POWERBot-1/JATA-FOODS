CREATE TYPE "BuyerCartStatus" AS ENUM ('ACTIVE', 'CHECKED_OUT', 'ABANDONED');

CREATE TABLE "BuyerCart" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "buyerId" TEXT NOT NULL,
  "principalId" TEXT NOT NULL,
  "membershipId" TEXT NOT NULL,
  "status" "BuyerCartStatus" NOT NULL DEFAULT 'ACTIVE',
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BuyerCart_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BuyerCartLine" (
  "id" TEXT NOT NULL,
  "cartId" TEXT NOT NULL,
  "productId" TEXT NOT NULL,
  "quantity" DECIMAL(12,3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BuyerCartLine_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BuyerCart_tenantId_principalId_status_key" ON "BuyerCart"("tenantId", "principalId", "status");
CREATE INDEX "BuyerCart_principalId_updatedAt_idx" ON "BuyerCart"("principalId", "updatedAt");
CREATE UNIQUE INDEX "BuyerCartLine_cartId_productId_key" ON "BuyerCartLine"("cartId", "productId");
CREATE INDEX "BuyerCartLine_productId_idx" ON "BuyerCartLine"("productId");

ALTER TABLE "BuyerCart" ADD CONSTRAINT "BuyerCart_tenantId_buyerId_fkey"
  FOREIGN KEY ("tenantId", "buyerId") REFERENCES "CommerceTenant"("id", "buyerId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BuyerCart" ADD CONSTRAINT "BuyerCart_buyerId_fkey"
  FOREIGN KEY ("buyerId") REFERENCES "Buyer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BuyerCart" ADD CONSTRAINT "BuyerCart_principalId_fkey"
  FOREIGN KEY ("principalId") REFERENCES "CommercePrincipal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BuyerCart" ADD CONSTRAINT "BuyerCart_membershipId_fkey"
  FOREIGN KEY ("membershipId") REFERENCES "BuyerMembership"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BuyerCartLine" ADD CONSTRAINT "BuyerCartLine_cartId_fkey"
  FOREIGN KEY ("cartId") REFERENCES "BuyerCart"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BuyerCartLine" ADD CONSTRAINT "BuyerCartLine_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
