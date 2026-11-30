import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isRecentMfaVerification } from "./staff-sessions";

export type SupplierMembershipCapability =
  | "OFFER_READ" | "OFFER_WRITE" | "INVENTORY_READ" | "INVENTORY_WRITE"
  | "ORDER_READ" | "ORDER_ACKNOWLEDGE" | "BUSINESS_PROFILE_READ" | "BUSINESS_PROFILE_WRITE";
export type SupplierMembershipRole =
  | "SUPPLIER_ADMIN" | "CATALOGUE_MANAGER" | "INVENTORY_MANAGER" | "ORDER_MANAGER";

export class SupplierMembershipRejectedError extends Error {
  constructor(message = "Supplier membership action is not authorized or eligible") {
    super(message);
    this.name = "SupplierMembershipRejectedError";
  }
}

const CAPABILITIES: SupplierMembershipCapability[] = [
  "OFFER_READ", "OFFER_WRITE", "INVENTORY_READ", "INVENTORY_WRITE",
  "ORDER_READ", "ORDER_ACKNOWLEDGE", "BUSINESS_PROFILE_READ", "BUSINESS_PROFILE_WRITE",
];

export async function approveSupplierMembership(
  db: PrismaClient,
  input: {
    supplierId: string;
    principalId: string;
    role: SupplierMembershipRole;
    capabilities: readonly SupplierMembershipCapability[];
    approvalRef: string;
    actorStaffUserId: string;
    staffSessionId: string;
    mfaVerifiedAt: Date;
    now?: Date;
  },
): Promise<{ membershipId: string }> {
  const now = input.now ?? new Date();
  if (!input.supplierId.trim() || !input.principalId.trim() || !input.approvalRef.trim() ||
      !input.actorStaffUserId.trim() || !input.staffSessionId.trim() ||
      !isRecentMfaVerification(input.mfaVerifiedAt, now) ||
      input.capabilities.some(cap => !CAPABILITIES.includes(cap))) {
    throw new SupplierMembershipRejectedError("Valid membership grant, capabilities and recent MFA are required");
  }

  return db.$transaction(async tx => {
    const session = await tx.staffSession.findUnique({
      where: { id: input.staffSessionId },
      select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true },
    });
    if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
        session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
      throw new SupplierMembershipRejectedError("An active MFA-verified staff session is required");
    }
    const actor = await tx.staffUser.findUnique({
      where: { id: input.actorStaffUserId },
      select: { id: true, status: true, role: true, mfaEnforced: true,
        mfaCredential: { select: { verifiedAt: true, enabledAt: true } } },
    });
    if (!actor || actor.status !== "ACTIVE" || actor.role !== "OWNER" || !actor.mfaEnforced ||
        !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
        input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
        input.mfaVerifiedAt < actor.mfaCredential.enabledAt) {
      throw new SupplierMembershipRejectedError("Only an active OWNER with enrolled MFA may grant supplier access");
    }
    const [supplier, principal] = await Promise.all([
      tx.supplier.findUnique({ where: { id: input.supplierId }, select: { id: true, status: true } }),
      tx.commercePrincipal.findUnique({ where: { id: input.principalId }, select: { id: true, kind: true, status: true } }),
    ]);
    if (!supplier || supplier.status !== "APPROVED" || !principal ||
        principal.kind !== "SUPPLIER" || principal.status !== "ACTIVE") {
      throw new SupplierMembershipRejectedError("Supplier and supplier principal must both be approved and active");
    }
    const existing = await tx.supplierMembership.findUnique({
      where: { supplierId_principalId: { supplierId: supplier.id, principalId: principal.id } },
      select: { id: true, status: true },
    });
    if (existing && existing.status !== "PENDING") {
      throw new SupplierMembershipRejectedError("Supplier membership already exists or was previously closed");
    }
    const membership = existing
      ? await tx.supplierMembership.update({
          where: { id: existing.id },
          data: { status: "ACTIVE", role: input.role, capabilities: [...new Set(input.capabilities)],
            approvedAt: now, approvalRef: input.approvalRef, version: { increment: 1 } },
          select: { id: true },
        })
      : await tx.supplierMembership.create({
          data: { supplierId: supplier.id, principalId: principal.id, status: "ACTIVE",
            role: input.role, capabilities: [...new Set(input.capabilities)],
            approvedAt: now, approvalRef: input.approvalRef },
          select: { id: true },
        });
    await tx.auditEvent.create({
      data: { actorId: actor.id, action: "SUPPLIER_MEMBERSHIP_APPROVED",
        entityType: "SupplierMembership", entityId: membership.id,
        metadata: { supplierId: supplier.id, principalId: principal.id,
          role: input.role, capabilities: [...new Set(input.capabilities)].join(","),
          approvalRef: input.approvalRef }, createdAt: now },
    });
    return { membershipId: membership.id };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function revokeSupplierMembership(
  db: PrismaClient,
  input: { membershipId: string; actorStaffUserId: string; staffSessionId: string; mfaVerifiedAt: Date; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();
  if (!input.membershipId.trim() || !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new SupplierMembershipRejectedError();
  }
  await db.$transaction(async tx => {
    const session = await tx.staffSession.findUnique({ where: { id: input.staffSessionId },
      select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true } });
    if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
        session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
      throw new SupplierMembershipRejectedError();
    }
    const actor = await tx.staffUser.findUnique({ where: { id: input.actorStaffUserId },
      select: { id: true, status: true, role: true, mfaEnforced: true,
        mfaCredential: { select: { verifiedAt: true, enabledAt: true } } } });
    if (!actor || actor.status !== "ACTIVE" || actor.role !== "OWNER" || !actor.mfaEnforced ||
        !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
        input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
        input.mfaVerifiedAt < actor.mfaCredential.enabledAt) throw new SupplierMembershipRejectedError();
    const membership = await tx.supplierMembership.findUnique({ where: { id: input.membershipId },
      select: { id: true, status: true, supplierId: true, principalId: true } });
    if (!membership || membership.status !== "ACTIVE") throw new SupplierMembershipRejectedError();
    await tx.supplierMembership.update({ where: { id: membership.id },
      data: { status: "SUSPENDED", revokedAt: now, version: { increment: 1 } } });
    await tx.auditEvent.create({ data: { actorId: actor.id, action: "SUPPLIER_MEMBERSHIP_REVOKED",
      entityType: "SupplierMembership", entityId: membership.id,
      metadata: { supplierId: membership.supplierId, principalId: membership.principalId }, createdAt: now } });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

/** Database-derived capability context; role labels never imply permissions. */
export async function loadSupplierMembershipContext(
  db: PrismaClient,
  principalId: string,
  supplierId: string,
  now = new Date(),
): Promise<{ membershipId: string; supplierId: string; principalId: string;
  role: SupplierMembershipRole; capabilities: SupplierMembershipCapability[] } | null> {
  const membership = await db.supplierMembership.findFirst({
    where: { principalId, supplierId, status: "ACTIVE",
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      supplier: { status: "APPROVED" },
      principal: { kind: "SUPPLIER", status: "ACTIVE" } },
    select: { id: true, supplierId: true, principalId: true, role: true, capabilities: true },
  });
  if (!membership) return null;
  return { membershipId: membership.id, supplierId: membership.supplierId,
    principalId: membership.principalId, role: membership.role,
    capabilities: membership.capabilities };
}

export function hasSupplierCapability(
  context: { capabilities: readonly SupplierMembershipCapability[] } | null,
  capability: SupplierMembershipCapability,
): boolean {
  return Boolean(context && context.capabilities.includes(capability));
}
