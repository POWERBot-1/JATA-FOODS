import { createHmac, randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";

const RATE_LIMIT_WINDOW_MINUTES = 15;
const RATE_LIMIT_MAX_ATTEMPTS = 5;
const RATE_LIMIT_LOCK_MINUTES = 15;

function authBucketHash(scope: "account" | "ip", identifier: string, pepper: string): string {
  if (typeof identifier !== "string" || !identifier.trim() || identifier.length > 320) {
    throw new Error("Invalid authentication rate-limit identity");
  }
  if (typeof pepper !== "string" || Buffer.byteLength(pepper, "utf8") < 32) {
    throw new Error("AUTH_RATE_LIMIT_PEPPER must contain at least 32 bytes");
  }
  return createHmac("sha256", pepper)
    .update(`${scope}: ${identifier.trim().toLowerCase()}`, "utf8")
    .digest("hex");
}

/**
 * Atomically consume one failed-authentication attempt for one identity.
 * Store only a keyed digest; never persist raw account identifiers or IPs.
 * Call once for the account identity and once for the client IP.
 */
export async function recordFailedAuthAttempt(
  db: PrismaClient,
  input: {
    scope: "account" | "ip";
    identifier: string;
    pepper: string;
    now?: Date;
  },
): Promise<{ attempts: number; lockedUntil: Date | null; blocked: boolean }> {
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid rate-limit timestamp");
  const keyHash = authBucketHash(input.scope, input.identifier, input.pepper);
  const rows = await db.$queryRaw<Array<{ attempts: number; lockedUntil: Date | null }>>(Prisma.sql`
    INSERT INTO "AuthRateLimitBucket"
      ("id", "keyHash", "windowStartedAt", "attempts", "lockedUntil", "createdAt", "updatedAt")
    VALUES (${randomUUID()}, ${keyHash}, ${now}, 1, NULL, ${now}, ${now})
    ON CONFLICT ("keyHash") DO UPDATE SET
      "windowStartedAt" = CASE
        WHEN "AuthRateLimitBucket"."windowStartedAt" <= ${now} - INTERVAL '15 minutes'
          AND ("AuthRateLimitBucket"."lockedUntil" IS NULL OR "AuthRateLimitBucket"."lockedUntil" <= ${now})
        THEN ${now} ELSE "AuthRateLimitBucket"."windowStartedAt" END,
      "attempts" = CASE
        WHEN "AuthRateLimitBucket"."windowStartedAt" <= ${now} - INTERVAL '15 minutes'
          AND ("AuthRateLimitBucket"."lockedUntil" IS NULL OR "AuthRateLimitBucket"."lockedUntil" <= ${now})
        THEN 1 ELSE "AuthRateLimitBucket"."attempts" + 1 END,
      "lockedUntil" = CASE
        WHEN "AuthRateLimitBucket"."lockedUntil" > ${now}
        THEN "AuthRateLimitBucket"."lockedUntil"
        WHEN "AuthRateLimitBucket"."windowStartedAt" <= ${now} - INTERVAL '15 minutes'
          AND ("AuthRateLimitBucket"."lockedUntil" IS NULL OR "AuthRateLimitBucket"."lockedUntil" <= ${now})
        THEN NULL
        WHEN "AuthRateLimitBucket"."attempts" + 1 >= 5
        THEN ${now} + INTERVAL '15 minutes'
        ELSE NULL END,
      "updatedAt" = ${now}
    RETURNING "attempts", "lockedUntil"
  `);
  const row = rows[0];
  if (!row) throw new Error("Authentication rate-limit update returned no row");
  return {
    attempts: row.attempts,
    lockedUntil: row.lockedUntil,
    blocked: row.lockedUntil !== null && row.lockedUntil > now,
  };
}

/** Check a previously recorded bucket before doing expensive password work. */
export async function isAuthAttemptBlocked(
  db: PrismaClient,
  input: { scope: "account" | "ip"; identifier: string; pepper: string; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const keyHash = authBucketHash(input.scope, input.identifier, input.pepper);
  const bucket = await db.authRateLimitBucket.findUnique({
    where: { keyHash },
    select: { lockedUntil: true },
  });
  return Boolean(bucket?.lockedUntil && bucket.lockedUntil > now);
}

/** Clear only the successfully authenticated identity's bucket. */
export async function clearAuthAttemptBucket(
  db: PrismaClient,
  input: { scope: "account" | "ip"; identifier: string; pepper: string },
): Promise<void> {
  const keyHash = authBucketHash(input.scope, input.identifier, input.pepper);
  await db.authRateLimitBucket.deleteMany({ where: { keyHash } });
}

/**
 * Atomic compare-and-set: concurrent requests presenting the same TOTP
 * moving counter cannot both succeed. Call only after cryptographic matching.
 */
export async function consumeTotpCounter(
  db: PrismaClient,
  input: { staffUserId: string; counter: number; now?: Date },
): Promise<boolean> {
  if (!Number.isSafeInteger(input.counter) || input.counter < 0) return false;
  const result = await db.staffMfaCredential.updateMany({
    where: {
      staffUserId: input.staffUserId,
      verifiedAt: { not: null },
      enabledAt: { not: null },
      OR: [
        { lastAcceptedTotpStep: null },
        { lastAcceptedTotpStep: { lt: input.counter } },
      ],
    },
    data: { lastAcceptedTotpStep: input.counter },
  });
  return result.count === 1;
}
