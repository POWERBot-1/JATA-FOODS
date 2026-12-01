import { PrismaClient } from "@/generated/prisma/client";
import { decryptMfaSecret, matchTotpCounter, verifyPassword } from "./auth-crypto";
import {
  clearAuthAttemptBucket,
  consumeTotpCounter,
  isAuthAttemptBlocked,
  recordFailedAuthAttempt,
} from "./auth-protection";
import { issueStaffSession } from "./staff-sessions";

export interface StaffLoginInput {
  email: string;
  password: string;
  totpCode: string;
  clientIp: string;
  rateLimitPepper: string;
  mfaEncryptionKeyHex: string;
  mfaEncryptionKeyVersion: string;
  now?: Date;
}

export type StaffLoginResult =
  | { authenticated: true; session: { token: string; expiresAt: Date; staffUserId: string } }
  | { authenticated: false };

/**
 * Server-only password + TOTP login orchestration.
 * Caller must enforce same-origin/CSRF controls, parse the client IP safely,
 * and place the returned opaque token in a Secure/HttpOnly/SameSite cookie.
 * All authentication failures intentionally share one response shape.
 */
export async function authenticateStaffWithPasswordAndTotp(
  db: PrismaClient,
  input: StaffLoginInput,
): Promise<StaffLoginResult> {
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) return { authenticated: false };

  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!email || email.length > 254 || typeof input.password !== "string" ||
      typeof input.totpCode !== "string" || typeof input.clientIp !== "string" ||
      !input.clientIp.trim() || input.clientIp.length > 320) {
    return { authenticated: false };
  }

  const limitInput = {
    pepper: input.rateLimitPepper,
    now,
  };
  const [accountBlocked, ipBlocked] = await Promise.all([
    isAuthAttemptBlocked(db, { ...limitInput, scope: "account", identifier: email }),
    isAuthAttemptBlocked(db, { ...limitInput, scope: "ip", identifier: input.clientIp }),
  ]);
  if (accountBlocked || ipBlocked) return { authenticated: false };

  const staff = await db.staffUser.findUnique({
    where: { email },
    select: {
      id: true,
      status: true,
      mfaEnforced: true,
      passwordHash: true,
      mfaCredential: {
        select: {
          encryptedSecret: true,
          encryptionKeyVersion: true,
          verifiedAt: true,
          enabledAt: true,
        },
      },
    },
  });

  let passwordValid = false;
  if (staff?.passwordHash) {
    try {
      passwordValid = await verifyPassword(input.password, staff.passwordHash);
    } catch {
      passwordValid = false;
    }
  }

  let mfaValid = false;
  let matchedCounter: number | null = null;
  const credential = staff?.mfaCredential;
  if (passwordValid && staff?.status === "ACTIVE" && staff.mfaEnforced &&
      credential?.verifiedAt && credential.enabledAt &&
      credential.encryptionKeyVersion === input.mfaEncryptionKeyVersion) {
    try {
      const secret = decryptMfaSecret(
        credential.encryptedSecret,
        input.mfaEncryptionKeyHex,
        input.mfaEncryptionKeyVersion,
      );
      matchedCounter = matchTotpCounter(secret, input.totpCode, now);
      mfaValid = matchedCounter !== null;
    } catch {
      mfaValid = false;
    }
  }

  if (!staff || !passwordValid || !mfaValid || matchedCounter === null) {
    await Promise.all([
      recordFailedAuthAttempt(db, {
        scope: "account", identifier: email, pepper: input.rateLimitPepper, now,
      }),
      recordFailedAuthAttempt(db, {
        scope: "ip", identifier: input.clientIp, pepper: input.rateLimitPepper, now,
      }),
    ]);
    return { authenticated: false };
  }

  const consumed = await consumeTotpCounter(db, {
    staffUserId: staff.id,
    counter: matchedCounter,
    now,
  });
  if (!consumed) {
    await Promise.all([
      recordFailedAuthAttempt(db, {
        scope: "account", identifier: email, pepper: input.rateLimitPepper, now,
      }),
      recordFailedAuthAttempt(db, {
        scope: "ip", identifier: input.clientIp, pepper: input.rateLimitPepper, now,
      }),
    ]);
    return { authenticated: false };
  }

  const session = await issueStaffSession(db, {
    staffUserId: staff.id,
    mfaVerifiedAt: now,
    now,
  });

  await Promise.all([
    clearAuthAttemptBucket(db, { scope: "account", identifier: email, pepper: input.rateLimitPepper }),
    clearAuthAttemptBucket(db, { scope: "ip", identifier: input.clientIp, pepper: input.rateLimitPepper }),
  ]);

  return { authenticated: true, session };
}
