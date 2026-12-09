-- PHASE 25E — REVIEW ONLY. NOT EXECUTED.
-- Apply only through a separately approved, backed-up production migration.
-- Generated to match prisma/schema.prisma model SupplierProductProposal.

CREATE TYPE "SupplierProductProposalStatus" AS ENUM (
  'PENDING_REVIEW',
  'APPROVED',
  'REJECTED',
  'WITHDRAWN'
);

CREATE TABLE "SupplierProductProposal" (
  "id" TEXT NOT NULL,
  "supplierId" TEXT NOT NULL,
  "submittedByPrincipalId" TEXT NOT NULL,
  "categoryId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "baseUnit" TEXT NOT NULL,
  "unitWeightKg" DECIMAL(10,3),
  "packDescription" TEXT,
  "storageType" TEXT NOT NULL,
  "requiresColdChain" BOOLEAN NOT NULL DEFAULT false,
  "proposedUnitPrice" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'KES',
  "minimumOrderQty" DECIMAL(12,3) NOT NULL DEFAULT 1,
  "status" "SupplierProductProposalStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
  "reviewNotes" TEXT,
  "reviewedByStaffUserId" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "publishedProductId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SupplierProductProposal_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SupplierProductProposal_supplierId_fkey"
    FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SupplierProductProposal_submittedByPrincipalId_fkey"
    FOREIGN KEY ("submittedByPrincipalId") REFERENCES "CommercePrincipal"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SupplierProductProposal_categoryId_fkey"
    FOREIGN KEY ("categoryId") REFERENCES "ProductCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SupplierProductProposal_reviewedByStaffUserId_fkey"
    FOREIGN KEY ("reviewedByStaffUserId") REFERENCES "StaffUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "SupplierProductProposal_publishedProductId_key"
  ON "SupplierProductProposal"("publishedProductId");
CREATE INDEX "SupplierProductProposal_supplierId_status_createdAt_idx"
  ON "SupplierProductProposal"("supplierId", "status", "createdAt");
CREATE INDEX "SupplierProductProposal_status_createdAt_idx"
  ON "SupplierProductProposal"("status", "createdAt");

-- Post-migration verification:
-- SELECT COUNT(*) FROM "SupplierProductProposal";
-- SELECT unnest(enum_range(NULL::"SupplierProductProposalStatus"));
