-- REVIEW ONLY — do not apply to Railway production without separate owner approval.
-- Mirrors the additive Prisma schema change for customer OIDC login transactions.

ALTER TYPE "CommerceSessionAssurance" ADD VALUE IF NOT EXISTS 'OIDC_VERIFIED';

CREATE TABLE "CustomerOidcLoginTransaction" (
  "id" TEXT NOT NULL,
  "stateHash" TEXT NOT NULL,
  "browserBindingHash" TEXT NOT NULL,
  "encryptedSecrets" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CustomerOidcLoginTransaction_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CustomerOidcLoginTransaction_stateHash_key"
  ON "CustomerOidcLoginTransaction"("stateHash");

CREATE INDEX "CustomerOidcLoginTransaction_expiresAt_consumedAt_idx"
  ON "CustomerOidcLoginTransaction"("expiresAt", "consumedAt");
