-- REVIEW ONLY: additive customer identity persistence.
-- Do not apply to any persistent database until a separately approved migration,
-- backup, recovery and schema-validation gate has passed.

CREATE TABLE "CommerceEmailLoginChallenge" (
  "id" TEXT NOT NULL,
  "emailHash" TEXT NOT NULL,
  "codeHash" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  "requestedIpHash" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CommerceEmailLoginChallenge_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CommerceEmailLoginChallenge_emailHash_createdAt_idx"
  ON "CommerceEmailLoginChallenge"("emailHash", "createdAt");
CREATE INDEX "CommerceEmailLoginChallenge_expiresAt_consumedAt_idx"
  ON "CommerceEmailLoginChallenge"("expiresAt", "consumedAt");

CREATE TABLE "CommerceWhatsAppLinkChallenge" (
  "id" TEXT NOT NULL,
  "principalId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "phoneE164" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CommerceWhatsAppLinkChallenge_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CommerceWhatsAppLinkChallenge_tokenHash_key"
  ON "CommerceWhatsAppLinkChallenge"("tokenHash");
CREATE INDEX "CommerceWhatsAppLinkChallenge_principalId_expiresAt_consume_idx"
  ON "CommerceWhatsAppLinkChallenge"("principalId", "expiresAt", "consumedAt");
CREATE INDEX "CommerceWhatsAppLinkChallenge_sessionId_expiresAt_consumedA_idx"
  ON "CommerceWhatsAppLinkChallenge"("sessionId", "expiresAt", "consumedAt");
CREATE INDEX "CommerceWhatsAppLinkChallenge_phoneE164_expiresAt_consumedA_idx"
  ON "CommerceWhatsAppLinkChallenge"("phoneE164", "expiresAt", "consumedAt");
ALTER TABLE "CommerceWhatsAppLinkChallenge"
  ADD CONSTRAINT "CommerceWhatsAppLinkChallenge_principalId_fkey"
  FOREIGN KEY ("principalId") REFERENCES "CommercePrincipal"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CommerceWhatsAppLinkChallenge"
  ADD CONSTRAINT "CommerceWhatsAppLinkChallenge_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "CommerceSession"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CommerceWhatsAppIdentity" (
  "id" TEXT NOT NULL,
  "principalId" TEXT NOT NULL,
  "phoneE164" TEXT NOT NULL,
  "verifiedAt" TIMESTAMP(3) NOT NULL,
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CommerceWhatsAppIdentity_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CommerceWhatsAppIdentity_phoneE164_key"
  ON "CommerceWhatsAppIdentity"("phoneE164");
CREATE INDEX "CommerceWhatsAppIdentity_principalId_revokedAt_idx"
  ON "CommerceWhatsAppIdentity"("principalId", "revokedAt");
ALTER TABLE "CommerceWhatsAppIdentity"
  ADD CONSTRAINT "CommerceWhatsAppIdentity_principalId_fkey"
  FOREIGN KEY ("principalId") REFERENCES "CommercePrincipal"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
