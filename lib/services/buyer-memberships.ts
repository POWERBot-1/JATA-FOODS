import { createHash, randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  requireBuyerCapability,
  type BuyerAuthorizationContext,
  type BuyerCapability,
  type BuyerMembershipRole,
} from "./buyer-authorization";

const INVITATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DEFAULT_INVITATION_TTL_MS = 72 * 60 * 60 * 1000;

function hashInvitationToken(token: string): string {
  if (!INVITATION_TOKEN_PATTERN.test(token)) throw new Error("Invalid buyer invitation token");
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function assertFutureDate(value: Date, now: Date): void {
  if (!Number.isFinite(value.getTime()) || value <= now) {
    throw new Error("A future expiry is required");
  }
}

function assertActor(context: BuyerAuthorizationContext, tenantId: string, now: Date): void {
  if (context.tenantId !== tenantId) throw new Error("Buyer capability is not authorized");
  requireBuyerCapability(context, "BUYER_MEMBER_MANAGE", now);
}

export interface CreatedBuyerInvitation {
  invitationId: string;
  token: string;
  expiresAt: Date;
}

export async function createBuyerInvitation(
  db: PrismaClient,
  actor: BuyerAuthorizationContext,
  input: {
    tenantId: string;
    role: BuyerMembershipRole;
    capabilities: readonly BuyerCapability[];
    invitedEmail?: string;
    expiresAt?: Date;
  },
  now = new Date(),
): Promise<CreatedBuyerInvitation> {
  assertActor(actor, input.tenantId, now);
  const expiresAt = input.expiresAt ?? new Date(now.getTime() + DEFAULT_INVITATION_TTL_MS);
  assertFutureDate(expiresAt, now);
  if (input.capabilities.some(capability => ![
    "CATALOGUE_READ", "CART_READ", "CART_CHANGE", "QUOTE_REQUEST",
    "ORDER_SUBMIT", "ORDER_READ", "SITE_MANAGE", "BUYER_MEMBER_MANAGE",
    "PURCHASE_APPROVE",
  ].includes(capability))) throw new Error("Unsupported buyer capability");

  const tenant = await db.commerceTenant.findUnique({
    where: { id: input.tenantId },
    select: { id: true, buyerId: true, status: true },
  });
  if (!tenant || tenant.status !== "ACTIVE") {
    throw new Error("Buyer tenant is not active");
  }

  const token = randomBytes(32).toString("base64url");
  const invitation = await db.buyerInvitation.create({
    data: {
      tenantId: tenant.id,
      buyerId: tenant.buyerId,
      tokenHash: hashInvitationToken(token),
      invitedEmail: input.invitedEmail?.trim().toLowerCase() || null,
      role: input.role,
      capabilities: [...new Set(input.capabilities)],
      expiresAt,
    },
    select: { id: true },
  });
  return { invitationId: invitation.id, token, expiresAt };
}

/** Invitation acceptance binds a verified, active customer principal; it never trusts phone/email as identity. */
export async function acceptBuyerInvitation(
  db: PrismaClient,
  token: string,
  principalId: string,
  now = new Date(),
): Promise<{ membershipId: string; tenantId: string }> {
  const tokenHash = hashInvitationToken(token);
  if (!principalId.trim()) throw new Error("An authenticated customer principal is required");

  return db.$transaction(async tx => {
    const invitation = await tx.buyerInvitation.findUnique({
      where: { tokenHash },
      select: {
        id: true, tenantId: true, buyerId: true, role: true,
        capabilities: true, status: true, expiresAt: true,
        tenant: { select: { status: true } },
      },
    });
    if (!invitation || invitation.status !== "PENDING" || invitation.expiresAt <= now ||
        invitation.tenant.status !== "ACTIVE") {
      throw new Error("Buyer invitation is unavailable");
    }

    const principal = await tx.commercePrincipal.findUnique({
      where: { id: principalId },
      select: { id: true, kind: true, status: true },
    });
    if (!principal || principal.kind !== "CUSTOMER" || principal.status !== "ACTIVE") {
      throw new Error("An active customer principal is required");
    }

    const existing = await tx.buyerMembership.findUnique({
      where: { tenantId_buyerId_principalId: {
        tenantId: invitation.tenantId,
        buyerId: invitation.buyerId,
        principalId,
      } },
      select: { id: true },
    });
    if (existing) throw new Error("Buyer membership already exists");

    const membership = await tx.buyerMembership.create({
      data: {
        tenantId: invitation.tenantId,
        buyerId: invitation.buyerId,
        principalId,
        status: "ACTIVE",
        role: invitation.role,
        capabilities: invitation.capabilities,
        approvedAt: now,
        approvalRef: invitation.id,
      },
      select: { id: true },
    });
    await tx.buyerInvitation.update({
      where: { id: invitation.id },
      data: { status: "ACCEPTED", acceptedAt: now },
    });
    return { membershipId: membership.id, tenantId: invitation.tenantId };
  });
}

/** Approve an existing pending membership; self-approval is explicitly forbidden. */
export async function approveBuyerMembership(
  db: PrismaClient,
  actor: BuyerAuthorizationContext,
  membershipId: string,
  approvalRef: string,
  now = new Date(),
): Promise<void> {
  requireBuyerCapability(actor, "BUYER_MEMBER_MANAGE", now);
  if (!approvalRef.trim()) throw new Error("An approval reference is required");
  await db.$transaction(async tx => {
    const target = await tx.buyerMembership.findUnique({
      where: { id: membershipId },
      select: { id: true, tenantId: true, principalId: true, status: true, tenant: { select: { status: true } } },
    });
    if (!target || target.tenantId !== actor.tenantId || target.status !== "PENDING" ||
        target.tenant.status !== "ACTIVE" || target.principalId === actor.principalId) {
      throw new Error("Buyer membership is not eligible for approval");
    }
    await tx.buyerMembership.update({
      where: { id: membershipId },
      data: { status: "ACTIVE", approvedAt: now, approvalRef, version: { increment: 1 } },
    });
  });
}

/** Suspend or revoke a single membership within the actor's authorized tenant. */
export async function changeBuyerMembershipStatus(
  db: PrismaClient,
  actor: BuyerAuthorizationContext,
  membershipId: string,
  action: "SUSPEND" | "REVOKE",
  now = new Date(),
): Promise<void> {
  requireBuyerCapability(actor, "BUYER_MEMBER_MANAGE", now);
  await db.$transaction(async tx => {
    const target = await tx.buyerMembership.findUnique({
      where: { id: membershipId },
      select: { id: true, tenantId: true, status: true, principalId: true },
    });
    if (!target || target.tenantId !== actor.tenantId || target.principalId === actor.principalId ||
        target.status !== "ACTIVE") throw new Error("Buyer membership is not eligible for change");
    await tx.buyerMembership.update({
      where: { id: membershipId },
      data: action === "SUSPEND"
        ? { status: "SUSPENDED", suspendedAt: now, version: { increment: 1 } }
        : { status: "REVOKED", revokedAt: now, version: { increment: 1 } },
    });
  });
}

/** Load authorization exclusively from database relations, never caller-supplied role/capability claims. */
export async function loadBuyerAuthorizationContext(
  db: PrismaClient,
  principalId: string,
  tenantId: string,
): Promise<BuyerAuthorizationContext | null> {
  const membership = await db.buyerMembership.findFirst({
    where: { principalId, tenantId, status: "ACTIVE" },
    select: {
      id: true, tenantId: true, principalId: true, status: true,
      role: true, capabilities: true, expiresAt: true,
      tenant: { select: { status: true } },
      principal: { select: { kind: true, status: true } },
    },
  });
  if (!membership) return null;
  return {
    principalId: membership.principalId,
    principalKind: membership.principal.kind,
    principalStatus: membership.principal.status,
    tenantId: membership.tenantId,
    tenantStatus: membership.tenant.status,
    membershipId: membership.id,
    membershipTenantId: membership.tenantId,
    membershipPrincipalId: membership.principalId,
    membershipStatus: membership.status,
    membershipRole: membership.role,
    capabilities: membership.capabilities,
    membershipExpiresAt: membership.expiresAt,
  };
}

export const buyerMembershipInvitationDefaults = {
  ttlMs: DEFAULT_INVITATION_TTL_MS,
  tokenBytes: 32,
} as const;
