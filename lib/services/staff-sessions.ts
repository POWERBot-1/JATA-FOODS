import { createHash, randomBytes } from "node:crypto";
import { PrismaClient } from "@/generated/prisma/client";

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_MFA_AGE_MS = 5 * 60 * 1000;
const TOKEN_BYTES = 32;

export interface IssuedStaffSession {
  /** Return this value once to the caller; persist only its SHA-256 digest. */
  token: string;
  expiresAt: Date;
  staffUserId: string;
}

export interface ResolvedStaffSession {
  id: string;
  staffUserId: string;
  email: string;
  displayName: string;
  role: "OWNER" | "SECURITY" | "OPERATIONS" | "PROCUREMENT" | "FINANCE" | "SUPPORT" | "AUDITOR";
  mfaVerifiedAt: Date;
  expiresAt: Date;
  commerceVersion: number;
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function isRecentMfaVerification(verifiedAt: Date, now: Date): boolean {
  const age = now.getTime() - verifiedAt.getTime();
  return Number.isFinite(age) && age >= 0 && age <= MAX_MFA_AGE_MS;
}

/**
 * Call only after a trusted server-side login flow has verified the password
 * and an enrolled MFA challenge. This module does not verify either factor.
 */
export async function issueStaffSession(
  db: PrismaClient,
  input: { staffUserId: string; mfaVerifiedAt: Date; now?: Date },
): Promise<IssuedStaffSession> {
  const now = input.now ?? new Date();
  if (!isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new Error("A recent verified MFA challenge is required");
  }

  const staff = await db.staffUser.findUnique({
    where: { id: input.staffUserId },
    select: {
      id: true,
      status: true,
      mfaEnforced: true,
      mfaCredential: { select: { verifiedAt: true, enabledAt: true } },
    },
  });

  if (!staff || staff.status !== "ACTIVE" || !staff.mfaEnforced ||
      !staff.mfaCredential?.verifiedAt || !staff.mfaCredential.enabledAt ||
      input.mfaVerifiedAt < staff.mfaCredential.verifiedAt ||
      input.mfaVerifiedAt < staff.mfaCredential.enabledAt) {
    throw new Error("Staff account is not eligible for a session");
  }

  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  await db.staffSession.create({
    data: {
      staffUserId: staff.id,
      tokenHash: hashSessionToken(token),
      mfaVerifiedAt: input.mfaVerifiedAt,
      expiresAt,
      lastSeenAt: now,
    },
  });

  return { token, expiresAt, staffUserId: staff.id };
}

/**
 * Resolve only an opaque bearer token supplied by a secure HttpOnly cookie
 * in a server-only route. Never expose this operation to client components.
 */
export async function resolveStaffSession(
  db: PrismaClient,
  token: string | null | undefined,
  now = new Date(),
): Promise<ResolvedStaffSession | null> {
  if (!token || token.length < 40 || token.length > 128) return null;
  const session = await db.staffSession.findUnique({
    where: { tokenHash: hashSessionToken(token) },
    include: {
      staffUser: {
        select: {
          id: true, email: true, displayName: true, role: true, status: true, mfaEnforced: true, commerceVersion: true,
          mfaCredential: { select: { verifiedAt: true, enabledAt: true } },
        },
      },
    },
  });

  if (!session || session.revokedAt || session.expiresAt <= now ||
      session.staffUser.status !== "ACTIVE" || !session.staffUser.mfaEnforced ||
      !session.staffUser.mfaCredential?.verifiedAt || !session.staffUser.mfaCredential.enabledAt ||
      session.mfaVerifiedAt < session.staffUser.mfaCredential.verifiedAt ||
      session.mfaVerifiedAt < session.staffUser.mfaCredential.enabledAt ||
      session.mfaVerifiedAt > now) return null;

  await db.staffSession.update({
    where: { id: session.id },
    data: { lastSeenAt: now },
  });

  return {
    id: session.id,
    staffUserId: session.staffUser.id,
    email: session.staffUser.email,
    displayName: session.staffUser.displayName,
    role: session.staffUser.role,
    commerceVersion: session.staffUser.commerceVersion,
    mfaVerifiedAt: session.mfaVerifiedAt,
    expiresAt: session.expiresAt,
  };
}

export async function revokeStaffSession(
  db: PrismaClient,
  token: string | null | undefined,
  now = new Date(),
): Promise<void> {
  if (!token || token.length < 40 || token.length > 128) return;
  await db.staffSession.updateMany({
    where: { tokenHash: hashSessionToken(token), revokedAt: null },
    data: { revokedAt: now },
  });
}
