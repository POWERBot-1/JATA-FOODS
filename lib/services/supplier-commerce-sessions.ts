import type { PrismaClient } from "@/generated/prisma/client";
import { createCommerceSessionToken, hashCommerceSessionToken, isCommerceSessionToken } from "./commerce-session-crypto";
import { loadSupplierMembershipContext, type SupplierMembershipCapability, type SupplierMembershipRole } from "./supplier-memberships";

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const SUPPLIER_SESSION_COOKIE = "jata_supplier_session";

export interface VerifiedSupplierIdentity {
  /** Exact issuer and subject from a cryptographically verified, allow-listed identity assertion. */
  issuer: string;
  subject: string;
  verifiedAt: Date;
  assurance: "PASSWORDLESS_VERIFIED" | "MFA_VERIFIED" | "PHISHING_RESISTANT" | "OIDC_VERIFIED";
}

export interface IssuedSupplierSession {
  token: string;
  expiresAt: Date;
  principalId: string;
  supplierId: string;
}

/**
 * Supplier-only counterpart to issueCommerceSession.
 * MUST only be called by a server-side identity callback after signature, issuer,
 * audience, nonce, expiry and replay validation. It never creates principals or
 * identity mappings and never accepts browser-supplied supplier IDs.
 */
export async function issueSupplierCommerceSession(
  db: PrismaClient,
  identity: VerifiedSupplierIdentity,
  now = new Date(),
): Promise<IssuedSupplierSession> {
  if (!identity.issuer.trim() || !identity.subject.trim() ||
      !Number.isFinite(identity.verifiedAt.getTime()) || identity.verifiedAt > now) {
    throw new Error("A verified supplier identity assertion is required");
  }
  const token = createCommerceSessionToken();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  const issued = await db.$transaction(async (tx) => {
    const mapping = await tx.commerceExternalIdentity.findUnique({
      where: { issuer_subject: { issuer: identity.issuer, subject: identity.subject } },
      select: { principalId: true, verifiedAt: true,
        principal: { select: { id: true, kind: true, status: true, revokedAt: true, suspendedAt: true } } },
    });
    if (!mapping || mapping.verifiedAt > identity.verifiedAt ||
        mapping.principal.kind !== "SUPPLIER" || mapping.principal.status !== "ACTIVE" ||
        mapping.principal.revokedAt || mapping.principal.suspendedAt) {
      throw new Error("Supplier identity is not eligible for a session");
    }
    const memberships = await tx.supplierMembership.findMany({
      where: { principalId: mapping.principalId, status: "ACTIVE",
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        supplier: { status: "APPROVED" } },
      select: { supplierId: true },
      take: 2,
    });
    if (memberships.length !== 1) {
      throw new Error("Exactly one active approved supplier membership is required");
    }
    const membership = memberships[0];
    await tx.commerceSession.create({
      data: { principalId: mapping.principalId, tokenHash: hashCommerceSessionToken(token),
        assurance: identity.assurance, authenticatedAt: identity.verifiedAt, expiresAt },
      select: { id: true },
    });
    return { principalId: mapping.principalId, supplierId: membership.supplierId };
  });
  return { token, expiresAt, ...issued };
}

export interface ResolvedSupplierSession {
  id: string;
  principalId: string;
  supplierId: string;
  expiresAt: Date;
  assurance: "PASSWORDLESS_VERIFIED" | "MFA_VERIFIED" | "PHISHING_RESISTANT" | "OIDC_VERIFIED";
  membership: {
    membershipId: string;
    role: SupplierMembershipRole;
    capabilities: SupplierMembershipCapability[];
  };
}

/** Resolve only an HttpOnly-cookie token; membership is reloaded from server-side records. */
export async function resolveSupplierCommerceSession(
  db: PrismaClient,
  token: string | null | undefined,
  now = new Date(),
): Promise<ResolvedSupplierSession | null> {
  if (!isCommerceSessionToken(token)) return null;
  const session = await db.commerceSession.findUnique({
    where: { tokenHash: hashCommerceSessionToken(token) },
    select: { id: true, principalId: true, assurance: true, expiresAt: true, revokedAt: true,
      rotatedAt: true, authenticatedAt: true,
      principal: { select: { status: true, kind: true, revokedAt: true, suspendedAt: true } } },
  });
  if (!session || session.revokedAt || session.rotatedAt || session.expiresAt <= now ||
      session.authenticatedAt > now || session.principal.kind !== "SUPPLIER" ||
      session.principal.status !== "ACTIVE" || session.principal.revokedAt || session.principal.suspendedAt) return null;

  // No supplier context is accepted from the browser. Until an explicit, audited
  // context-selection flow exists, fail closed when a principal has multiple memberships.
  const memberships = await db.supplierMembership.findMany({
    where: { principalId: session.principalId, status: "ACTIVE",
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      supplier: { status: "APPROVED" } },
    select: { supplierId: true },
    take: 2,
  });
  if (memberships.length !== 1) return null;
  const scoped = await loadSupplierMembershipContext(db, session.principalId, memberships[0].supplierId, now);
  if (!scoped) return null;
  return { id: session.id, principalId: session.principalId, supplierId: scoped.supplierId,
    expiresAt: session.expiresAt, assurance: session.assurance,
    membership: { membershipId: scoped.membershipId, role: scoped.role, capabilities: scoped.capabilities } };
}
