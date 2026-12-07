import { PrismaClient } from "@/generated/prisma/client";
import {
  createCommerceSessionToken,
  hashCommerceSessionToken,
  isCommerceSessionToken,
} from "./commerce-session-crypto";
import { CUSTOMER_STEP_UP_MAX_AGE_MS, CustomerStepUpRequiredError, isCustomerStepUpFresh } from "./customer-step-up";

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

export interface VerifiedCommerceStepUp {
  /** Exact issuer and subject from a cryptographically verified OIDC response. */
  issuer: string;
  subject: string;
  authenticatedAt: Date;
}

/**
 * Refresh the authentication time on the already-presented customer session
 * only after a one-shot OIDC max_age=0/prompt=login transaction has verified the
 * same immutable issuer/subject. The callback supplies no principal or tenant
 * authority; both are re-read and locked here.
 */
export async function completeCommerceSessionStepUp(
  db: PrismaClient,
  input: { sessionId: string; sessionToken: string; identity: VerifiedCommerceStepUp },
  now = new Date(),
): Promise<{ expiresAt: Date; authenticatedAt: Date }> {
  if (!input.sessionId || input.sessionId.length > 128 || !isCommerceSessionToken(input.sessionToken) ||
      !input.identity.issuer.trim() || input.identity.issuer.length > 2048 ||
      !input.identity.subject.trim() || input.identity.subject.length > 2048 ||
      !Number.isFinite(input.identity.authenticatedAt.getTime()) || !Number.isFinite(now.getTime())) {
    throw new CustomerStepUpRequiredError();
  }
  const tokenHash = hashCommerceSessionToken(input.sessionToken);
  try {
    return await db.$transaction(async (tx) => {
      const [session] = await tx.$queryRaw<Array<{
        id: string; principalId: string; authenticatedAt: Date; expiresAt: Date;
        revokedAt: Date | null; rotatedAt: Date | null;
      }>>`
        SELECT id, "principalId", "authenticatedAt", "expiresAt", "revokedAt", "rotatedAt"
        FROM "CommerceSession"
        WHERE id = ${input.sessionId} AND "tokenHash" = ${tokenHash}
        FOR UPDATE`;
      if (!session) throw new CustomerStepUpRequiredError();

      const [principal] = await tx.$queryRaw<Array<{
        id: string; kind: string; status: string; revokedAt: Date | null; suspendedAt: Date | null;
      }>>`
        SELECT id, kind::text AS kind, status::text AS status, "revokedAt", "suspendedAt"
        FROM "CommercePrincipal" WHERE id = ${session.principalId} FOR SHARE`;
      const [identity] = await tx.$queryRaw<Array<{ principalId: string; verifiedAt: Date }>>`
        SELECT "principalId", "verifiedAt" FROM "CommerceExternalIdentity"
        WHERE issuer = ${input.identity.issuer} AND subject = ${input.identity.subject}
        FOR SHARE`;
      const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
      const checkedAt = clock?.now;
      if (!checkedAt || !Number.isFinite(checkedAt.getTime()) ||
          !principal || principal.id !== session.principalId || principal.kind !== "CUSTOMER" ||
          principal.status !== "ACTIVE" || principal.revokedAt || principal.suspendedAt ||
          !identity || identity.principalId !== principal.id || identity.verifiedAt > checkedAt ||
          session.revokedAt || session.rotatedAt || session.authenticatedAt > checkedAt || session.expiresAt <= checkedAt ||
          input.identity.authenticatedAt < session.authenticatedAt ||
          input.identity.authenticatedAt.getTime() > checkedAt.getTime() + 60_000 ||
          !isCustomerStepUpFresh(input.identity.authenticatedAt, checkedAt)) {
        throw new CustomerStepUpRequiredError();
      }

      const updated = await tx.commerceSession.updateMany({
        where: {
          id: session.id,
          tokenHash,
          principalId: principal.id,
          revokedAt: null,
          rotatedAt: null,
          expiresAt: { gt: checkedAt },
          authenticatedAt: session.authenticatedAt,
        },
        data: { authenticatedAt: input.identity.authenticatedAt },
      });
      if (updated.count !== 1) throw new CustomerStepUpRequiredError();
      await tx.auditEvent.create({ data: {
        action: "CUSTOMER_STEP_UP_COMPLETED",
        entityType: "CommercePrincipal",
        entityId: principal.id,
        metadata: { method: "OIDC", maxAgeSeconds: Math.floor(CUSTOMER_STEP_UP_MAX_AGE_MS / 1000) },
        createdAt: checkedAt,
      } });
      return { expiresAt: session.expiresAt, authenticatedAt: input.identity.authenticatedAt };
    }, { maxWait: 5000, timeout: 20_000 });
  } catch (error) {
    if (error instanceof CustomerStepUpRequiredError) throw error;
    // Database/provider state is not surfaced to the browser as a success.
    throw new CustomerStepUpRequiredError();
  }
}

export interface ResolvedCommerceSession {
  id: string;
  principalId: string;
  authenticatedAt: Date;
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
    authenticatedAt: session.authenticatedAt,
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
