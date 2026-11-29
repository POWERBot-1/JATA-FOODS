import { PrismaClient } from "@/generated/prisma/client";
import {
  decryptMfaSecret,
  encryptMfaSecret,
  generateMfaSecret,
  matchTotpCounter,
} from "./auth-crypto";

export class MfaEnrollmentRejectedError extends Error {
  constructor() {
    super("MFA enrolment is unavailable for this account");
    this.name = "MfaEnrollmentRejectedError";
  }
}

function isUniqueConflict(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

function validateKeyConfig(keyHex: string, keyVersion: string): void {
  if (!/^[a-f0-9]{64}$/i.test(keyHex) || !keyVersion || keyVersion.length > 64) {
    throw new Error("MFA encryption configuration is invalid");
  }
}

/**
 * Start TOTP enrolment for a PENDING staff account.
 * The Base32 secret is returned once to a trusted server-side caller only.
 * Never log it, persist it in plaintext, or send it through an untrusted channel.
 */
export async function startStaffMfaEnrollment(
  db: PrismaClient,
  input: {
    staffUserId: string;
    encryptionKeyHex: string;
    encryptionKeyVersion: string;
    issuer?: string;
    now?: Date;
  },
): Promise<{ secret: string; otpauthUri: string }> {
  validateKeyConfig(input.encryptionKeyHex, input.encryptionKeyVersion);
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid MFA enrolment timestamp");
  const issuer = (input.issuer ?? "JATA FOODS").trim();
  if (!issuer || issuer.length > 64) throw new Error("Invalid MFA issuer");

  const staff = await db.staffUser.findUnique({
    where: { id: input.staffUserId },
    select: { id: true, email: true, status: true, mfaEnforced: true },
  });
  if (!staff || staff.status !== "PENDING" || !staff.mfaEnforced) {
    throw new MfaEnrollmentRejectedError();
  }

  const existing = await db.staffMfaCredential.findUnique({
    where: { staffUserId: staff.id },
    select: { verifiedAt: true, enabledAt: true },
  });
  if (existing?.verifiedAt || existing?.enabledAt) throw new MfaEnrollmentRejectedError();

  const secret = generateMfaSecret();
  const encryptedSecret = encryptMfaSecret(
    secret, input.encryptionKeyHex, input.encryptionKeyVersion,
  );

  try {
    await db.$transaction(async (tx) => {
      if (existing) {
        const updated = await tx.staffMfaCredential.updateMany({
          where: { staffUserId: staff.id, verifiedAt: null, enabledAt: null },
          data: {
            encryptedSecret,
            encryptionKeyVersion: input.encryptionKeyVersion,
            lastAcceptedTotpStep: null,
          },
        });
        if (updated.count !== 1) throw new MfaEnrollmentRejectedError();
      } else {
        await tx.staffMfaCredential.create({
          data: {
            staffUserId: staff.id,
            encryptedSecret,
            encryptionKeyVersion: input.encryptionKeyVersion,
          },
        });
      }

      await tx.auditEvent.create({
        data: {
          actorId: staff.id,
          action: "STAFF_MFA_ENROLLMENT_STARTED",
          entityType: "StaffUser",
          entityId: staff.id,
          metadata: { method: "TOTP", keyVersion: input.encryptionKeyVersion },
          createdAt: now,
        },
      });
    });
  } catch (error) {
    if (error instanceof MfaEnrollmentRejectedError) throw error;
    if (isUniqueConflict(error)) throw new MfaEnrollmentRejectedError();
    throw error;
  }

  const label = encodeURIComponent(`${issuer}:${staff.email}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: "6",
    period: "30",
  });
  return { secret, otpauthUri: `otpauth://totp/${label}?${params.toString()}` };
}

/**
 * Verify first TOTP challenge and atomically activate the MFA credential.
 * The account itself remains PENDING; this does not issue a session or activate staff.
 */
export async function confirmStaffMfaEnrollment(
  db: PrismaClient,
  input: {
    staffUserId: string;
    submittedCode: string;
    encryptionKeyHex: string;
    encryptionKeyVersion: string;
    now?: Date;
  },
): Promise<boolean> {
  validateKeyConfig(input.encryptionKeyHex, input.encryptionKeyVersion);
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) return false;

  const staff = await db.staffUser.findUnique({
    where: { id: input.staffUserId },
    select: {
      id: true,
      status: true,
      mfaEnforced: true,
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
  const credential = staff?.mfaCredential;
  if (!staff || staff.status !== "PENDING" || !staff.mfaEnforced ||
      !credential || credential.verifiedAt || credential.enabledAt ||
      credential.encryptionKeyVersion !== input.encryptionKeyVersion) return false;

  let secret: string;
  try {
    secret = decryptMfaSecret(
      credential.encryptedSecret, input.encryptionKeyHex, input.encryptionKeyVersion,
    );
  } catch {
    return false;
  }

  const counter = matchTotpCounter(secret, input.submittedCode, now);
  if (counter === null) return false;

  try {
    return await db.$transaction(async (tx) => {
      const updated = await tx.staffMfaCredential.updateMany({
        where: {
          staffUserId: staff.id,
          verifiedAt: null,
          enabledAt: null,
          OR: [
            { lastAcceptedTotpStep: null },
            { lastAcceptedTotpStep: { lt: counter } },
          ],
        },
        data: {
          verifiedAt: now,
          enabledAt: now,
          lastAcceptedTotpStep: counter,
        },
      });
      if (updated.count !== 1) return false;

      await tx.auditEvent.create({
        data: {
          actorId: staff.id,
          action: "STAFF_MFA_ENROLLMENT_VERIFIED",
          entityType: "StaffUser",
          entityId: staff.id,
          metadata: { method: "TOTP", counter },
          createdAt: now,
        },
      });
      return true;
    });
  } catch (error) {
    if (isUniqueConflict(error)) return false;
    throw error;
  }
}
