import { createHash, randomBytes } from "node:crypto";
import { PrismaClient } from "@/generated/prisma/client";
import { BUYER_CAPABILITIES, type BuyerAuthorization, type BuyerAuthorizationContext,
  type BuyerCapability, type BuyerMembershipRole } from "./buyer-authorization";
import { assertBuyerAuthorizationFresh, BuyerAuthorizationRejectedError, lockBuyerAuthorization,
  lockBuyerTenant, lockCustomerSession, requireLockedBuyer } from "./buyer-authorization-transaction";

const INVITATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DEFAULT_INVITATION_TTL_MS = 72 * 60 * 60 * 1000;
const MAX_INVITATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function hashInvitationToken(token: string): string {
  if (!INVITATION_TOKEN_PATTERN.test(token)) throw new Error("Invalid buyer invitation token");
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export interface CreatedBuyerInvitation { invitationId: string; token: string; expiresAt: Date }

/** Requires a bearer session and revalidates the versioned grant under row locks. */
export async function createBuyerInvitation(
  db: PrismaClient,
  authorization: BuyerAuthorization,
  input: { tenantId: string; role: BuyerMembershipRole; capabilities: readonly BuyerCapability[];
    invitedEmail?: string; expiresAt?: Date },
): Promise<CreatedBuyerInvitation> {
  if (!input || !["BUYER_ADMIN", "BUYER_BUYER", "BUYER_APPROVER"].includes(input.role) ||
      !Array.isArray(input.capabilities) || input.capabilities.some(capability => !BUYER_CAPABILITIES.includes(capability))) {
    throw new Error("Unsupported buyer invitation");
  }
  return db.$transaction(async tx => {
    const actor = await requireLockedBuyer(tx, authorization, input.tenantId, "BUYER_MEMBER_MANAGE");
    // A manager cannot delegate capabilities they do not currently hold.
    if (input.capabilities.some(capability => !actor.membership.capabilities.includes(capability))) {
      throw new BuyerAuthorizationRejectedError();
    }
    const now = actor.checkedAt;
    const expiresAt = input.expiresAt ?? new Date(now.getTime() + DEFAULT_INVITATION_TTL_MS);
    if (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime()) || expiresAt <= now ||
        expiresAt.getTime() > now.getTime() + MAX_INVITATION_TTL_MS) throw new Error("A valid future expiry is required");
    const token = randomBytes(32).toString("base64url");
    const invitation = await tx.buyerInvitation.create({ data: {
      tenantId: actor.tenant.id, buyerId: actor.tenant.buyerId, tokenHash: hashInvitationToken(token),
      invitedEmail: input.invitedEmail?.trim().toLowerCase() || null, role: input.role,
      capabilities: [...new Set(input.capabilities)], expiresAt,
    }, select: { id: true } });
    await tx.auditEvent.create({ data: { action: "BUYER_INVITATION_CREATED", entityType: "BuyerInvitation", entityId: invitation.id,
      metadata: { tenantId: actor.tenant.id, principalId: actor.principal.id, membershipId: actor.membership.id,
        membershipVersion: actor.membership.version, role: input.role, capabilities: [...new Set(input.capabilities)] } } });
    await assertBuyerAuthorizationFresh(tx, actor);
    return { invitationId: invitation.id, token, expiresAt };
  });
}

/**
 * Consumes the invitation for the principal authenticated by the bearer session.
 * No email, phone, principal ID, or client-supplied role is treated as identity.
 * No provider callback or invitation transport is enabled by this service.
 */
export async function acceptBuyerInvitation(
  db: PrismaClient,
  token: string,
  sessionToken: string,
): Promise<{ membershipId: string; tenantId: string }> {
  const tokenHash = hashInvitationToken(token);
  return db.$transaction(async tx => {
    const customer = await lockCustomerSession(tx, sessionToken);
    const hint = await tx.buyerInvitation.findUnique({ where: { tokenHash }, select: { id: true, tenantId: true } });
    if (!hint) throw new Error("Buyer invitation is unavailable");
    const tenant = await lockBuyerTenant(tx, hint.tenantId);
    await tx.$queryRaw`SELECT id FROM "BuyerInvitation" WHERE id = ${hint.id} FOR UPDATE`;
    const invitation = await tx.buyerInvitation.findUnique({ where: { tokenHash }, select: {
      id: true, tenantId: true, buyerId: true, role: true, capabilities: true, status: true, expiresAt: true,
    } });
    const checkedAt = await assertBuyerAuthorizationFresh(tx, customer);
    if (!invitation || invitation.id !== hint.id || invitation.tenantId !== tenant.id || invitation.buyerId !== tenant.buyerId ||
        invitation.status !== "PENDING" || invitation.expiresAt <= checkedAt) throw new Error("Buyer invitation is unavailable");
    const existing = await tx.buyerMembership.findUnique({ where: { tenantId_buyerId_principalId: {
      tenantId: tenant.id, buyerId: tenant.buyerId, principalId: customer.principal.id,
    } }, select: { id: true } });
    if (existing) throw new Error("Buyer membership already exists");
    const now = await assertBuyerAuthorizationFresh(tx, customer);
    const claimed = await tx.buyerInvitation.updateMany({
      where: { id: invitation.id, status: "PENDING", expiresAt: { gt: now }, tenant: { status: "ACTIVE" } },
      data: { status: "ACCEPTED", acceptedAt: now },
    });
    if (claimed.count !== 1) throw new Error("Buyer invitation is unavailable");
    const membership = await tx.buyerMembership.create({ data: {
      tenantId: tenant.id, buyerId: tenant.buyerId, principalId: customer.principal.id, status: "ACTIVE",
      role: invitation.role, capabilities: invitation.capabilities, approvedAt: now, approvalRef: invitation.id,
    }, select: { id: true } });
    await tx.auditEvent.create({ data: { action: "BUYER_INVITATION_ACCEPTED", entityType: "BuyerMembership", entityId: membership.id,
      metadata: { tenantId: tenant.id, principalId: customer.principal.id, invitationId: invitation.id } } });
    const finalNow = await assertBuyerAuthorizationFresh(tx, customer);
    if (invitation.expiresAt <= finalNow) throw new Error("Buyer invitation is unavailable");
    return { membershipId: membership.id, tenantId: tenant.id };
  });
}

/** Approve a pending membership using currently held, explicitly delegable capabilities. */
export async function approveBuyerMembership(
  db: PrismaClient,
  authorization: BuyerAuthorization,
  membershipId: string,
  approvalRef: string,
): Promise<void> {
  if (!membershipId?.trim() || !approvalRef?.trim()) throw new Error("An approval reference is required");
  await db.$transaction(async tx => {
    const actor = await requireLockedBuyer(tx, authorization, authorization.context.tenantId, "BUYER_MEMBER_MANAGE");
    const target = await tx.buyerMembership.findUnique({ where: { id: membershipId }, select: {
      id: true, tenantId: true, principalId: true, status: true, version: true, capabilities: true, expiresAt: true,
    } });
    if (!target || target.tenantId !== actor.tenant.id || target.status !== "PENDING" ||
        target.principalId === actor.principal.id || (target.expiresAt && target.expiresAt <= actor.checkedAt) ||
        target.capabilities.some(capability => !actor.membership.capabilities.includes(capability))) {
      throw new Error("Buyer membership is not eligible for approval");
    }
    const [principal] = await tx.$queryRaw<Array<{ kind: string; status: string; revokedAt: Date | null; suspendedAt: Date | null }>>`
      SELECT kind::text AS kind, status::text AS status, "revokedAt", "suspendedAt" FROM "CommercePrincipal"
      WHERE id = ${target.principalId} FOR SHARE`;
    if (!principal || principal.kind !== "CUSTOMER" || principal.status !== "ACTIVE" || principal.revokedAt || principal.suspendedAt) {
      throw new Error("Buyer membership is not eligible for approval");
    }
    const changed = await tx.buyerMembership.updateMany({ where: { id: target.id, tenantId: actor.tenant.id,
      status: "PENDING", version: target.version }, data: { status: "ACTIVE", approvedAt: actor.checkedAt,
      approvalRef: approvalRef.trim(), version: { increment: 1 } } });
    if (changed.count !== 1) throw new Error("Buyer membership changed during approval");
    await tx.auditEvent.create({ data: { action: "BUYER_MEMBERSHIP_APPROVED", entityType: "BuyerMembership", entityId: target.id,
      metadata: { tenantId: actor.tenant.id, principalId: actor.principal.id, targetPrincipalId: target.principalId,
        membershipVersion: target.version + 1, approvalRef: approvalRef.trim() } } });
    const now = await assertBuyerAuthorizationFresh(tx, actor);
    if (target.expiresAt && target.expiresAt <= now) throw new Error("Buyer membership expired during approval");
  });
}

/** Suspend/revoke another member, with current actor authority locked until commit. */
export async function changeBuyerMembershipStatus(
  db: PrismaClient,
  authorization: BuyerAuthorization,
  membershipId: string,
  action: "SUSPEND" | "REVOKE",
): Promise<void> {
  if (!membershipId?.trim() || !["SUSPEND", "REVOKE"].includes(action)) throw new Error("Invalid membership change");
  await db.$transaction(async tx => {
    const actor = await requireLockedBuyer(tx, authorization, authorization.context.tenantId, "BUYER_MEMBER_MANAGE");
    const target = await tx.buyerMembership.findUnique({ where: { id: membershipId },
      select: { id: true, tenantId: true, status: true, principalId: true, version: true } });
    if (!target || target.tenantId !== actor.tenant.id || target.principalId === actor.principal.id ||
        target.status !== "ACTIVE") throw new Error("Buyer membership is not eligible for change");
    const changed = await tx.buyerMembership.updateMany({ where: { id: target.id, tenantId: actor.tenant.id,
      status: "ACTIVE", version: target.version }, data: action === "SUSPEND"
      ? { status: "SUSPENDED", suspendedAt: actor.checkedAt, version: { increment: 1 } }
      : { status: "REVOKED", revokedAt: actor.checkedAt, version: { increment: 1 } } });
    if (changed.count !== 1) throw new Error("Buyer membership changed during update");
    await tx.auditEvent.create({ data: { action: `BUYER_MEMBERSHIP_${action === "SUSPEND" ? "SUSPENDED" : "REVOKED"}`,
      entityType: "BuyerMembership", entityId: target.id, metadata: { tenantId: actor.tenant.id,
        principalId: actor.principal.id, targetPrincipalId: target.principalId, membershipVersion: target.version + 1 } } });
    await assertBuyerAuthorizationFresh(tx, actor);
  });
}

/** Returns a versioned hint, not reusable authority. Every sensitive use revalidates it with the bearer. */
export async function loadBuyerAuthorizationContext(
  db: PrismaClient,
  sessionToken: string,
  tenantId: string,
): Promise<BuyerAuthorizationContext | null> {
  try {
    return await db.$transaction(async tx => (await lockBuyerAuthorization(tx, sessionToken, tenantId)).context);
  } catch (error) {
    if (error instanceof BuyerAuthorizationRejectedError) return null;
    throw error;
  }
}

export const buyerMembershipInvitationDefaults = { ttlMs: DEFAULT_INVITATION_TTL_MS, tokenBytes: 32 } as const;
