import { PrismaClient } from "@/generated/prisma/client";
import {
  createCommerceSessionToken,
  hashCommerceSessionToken,
  isCommerceSessionToken,
} from "./commerce-session-crypto";

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export interface VerifiedCommerceIdentity {
  /** Exact issuer and subject from a cryptographically verified OIDC assertion. */
  issuer: string;
  subject: string;
  verifiedAt: Date;
  assurance: "PASSWORDLESS_VERIFIED" | "MFA_VERIFIED" | "PHISHING_RESISTANT" | "OIDC_VERIFIED";
  /** Actual provider authentication time; verifiedAt remains the server verification time. */
  authenticatedAt?: Date;
}

export interface IssuedCommerceSession {
  token: string;
  expiresAt: Date;
  principalId: string;
}

/**
 * Creates a session only for an existing ACTIVE principal whose immutable
 * (issuer, subject) identity mapping is already stored and verified.
 *
 * The caller MUST be a server-only provider callback that has independently
 * validated signature, issuer allow-list, audience, nonce, expiry and replay.
 * This function intentionally does not create identities or activate principals.
 */
export async function issueCommerceSession(
  db: PrismaClient,
  identity: VerifiedCommerceIdentity,
  now = new Date(),
): Promise<IssuedCommerceSession> {
  if (!identity.issuer.trim() || !identity.subject.trim() ||
      !Number.isFinite(identity.verifiedAt.getTime()) || identity.verifiedAt > now ||
      (identity.authenticatedAt !== undefined &&
        (!Number.isFinite(identity.authenticatedAt.getTime()) || identity.authenticatedAt > now ||
          now.getTime() - identity.authenticatedAt.getTime() > 10 * 60 * 1000))) {
    throw new Error("A valid verified identity assertion is required");
  }

  const token = createCommerceSessionToken();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);

  const session = await db.$transaction(async (tx) => {
    const mapping = await tx.commerceExternalIdentity.findUnique({
      where: { issuer_subject: { issuer: identity.issuer, subject: identity.subject } },
      select: {
        principalId: true,
        verifiedAt: true,
        principal: { select: { id: true, kind: true, status: true, revokedAt: true, suspendedAt: true } },
      },
    });

    if (!mapping || mapping.verifiedAt > identity.verifiedAt ||
        mapping.principal.kind !== "CUSTOMER" || mapping.principal.status !== "ACTIVE" ||
        mapping.principal.revokedAt || mapping.principal.suspendedAt) {
      throw new Error("Commerce identity is not eligible for a session");
    }

    return tx.commerceSession.create({
      data: {
        principalId: mapping.principalId,
        tokenHash: hashCommerceSessionToken(token),
        assurance: identity.assurance,
        authenticatedAt: identity.authenticatedAt ?? identity.verifiedAt,
        expiresAt,
      },
      select: { principalId: true },
    });
  });

  return { token, expiresAt, principalId: session.principalId };
}

export interface ResolvedCommerceSession {
  id: string;
  principalId: string;
  expiresAt: Date;
  assurance: "PASSWORDLESS_VERIFIED" | "MFA_VERIFIED" | "PHISHING_RESISTANT" | "OIDC_VERIFIED";
}

/** Resolve a bearer token server-side; callers must read it from a secure HttpOnly cookie. */
export async function resolveCommerceSession(
  db: PrismaClient,
  token: string | null | undefined,
  now = new Date(),
): Promise<ResolvedCommerceSession | null> {
  if (!isCommerceSessionToken(token)) return null;

  const session = await db.commerceSession.findUnique({
    where: { tokenHash: hashCommerceSessionToken(token) },
    select: {
      id: true,
      principalId: true,
      assurance: true,
      expiresAt: true,
      revokedAt: true,
      rotatedAt: true,
      authenticatedAt: true,
      principal: { select: { status: true, kind: true, revokedAt: true, suspendedAt: true } },
    },
  });

  if (!session || session.revokedAt || session.rotatedAt || session.expiresAt <= now ||
      session.authenticatedAt > now || session.principal.kind !== "CUSTOMER" ||
      session.principal.status !== "ACTIVE" || session.principal.revokedAt || session.principal.suspendedAt) return null;

  return {
    id: session.id,
    principalId: session.principalId,
    expiresAt: session.expiresAt,
    assurance: session.assurance,
  };
}

/** Idempotent revocation. No account-wide or membership-wide changes are made. */
export async function revokeCommerceSession(
  db: PrismaClient,
  token: string | null | undefined,
  now = new Date(),
): Promise<void> {
  if (!isCommerceSessionToken(token)) return;
  await db.commerceSession.updateMany({
    where: {
      tokenHash: hashCommerceSessionToken(token),
      revokedAt: null,
    },
    data: { revokedAt: now },
  });
}
