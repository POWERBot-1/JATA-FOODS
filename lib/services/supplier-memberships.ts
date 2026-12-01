import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertStaffAuthorizationFresh, lockStaffAuthorization, type StaffAuthorization } from "./staff-authorization-transaction";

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
    authorization: StaffAuthorization;
  },
): Promise<{ membershipId: string }> {
  if (!input.supplierId.trim() || !input.principalId.trim() || !input.approvalRef.trim() || input.approvalRef.length > 160 ||
      !["SUPPLIER_ADMIN", "CATALOGUE_MANAGER", "INVENTORY_MANAGER", "ORDER_MANAGER"].includes(input.role) ||
      !Array.isArray(input.capabilities) || input.capabilities.some(cap => !CAPABILITIES.includes(cap))) {
    throw new SupplierMembershipRejectedError("Valid membership grant, capabilities and recent MFA are required");
  }

  return db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, input.authorization, "SUPPLIER_MEMBER_MANAGE");
    const now = actor.checkedAt;
    if (actor.role !== "OWNER") throw new SupplierMembershipRejectedError("OWNER approval is required in addition to the explicit capability");
    await tx.$queryRaw`SELECT id FROM "CommercePrincipal" WHERE id = ${input.principalId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "Supplier" WHERE id = ${input.supplierId} FOR SHARE`;
    const [supplier, principal] = await Promise.all([
      tx.supplier.findUnique({ where: { id: input.supplierId }, select: { id: true, status: true } }),
      tx.commercePrincipal.findUnique({ where: { id: input.principalId }, select: { id: true, kind: true, status: true, revokedAt: true, suspendedAt: true } }),
    ]);
    if (!supplier || supplier.status !== "APPROVED" || !principal ||
        principal.kind !== "SUPPLIER" || principal.status !== "ACTIVE" || principal.revokedAt || principal.suspendedAt) {
      throw new SupplierMembershipRejectedError("Supplier and supplier principal must both be approved and active");
    }
    await tx.$queryRaw`SELECT id FROM "SupplierMembership" WHERE "supplierId" = ${supplier.id}
      AND "principalId" = ${principal.id} FOR UPDATE`;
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
      data: { actorId: actor.staffUserId, action: "SUPPLIER_MEMBERSHIP_APPROVED",
        entityType: "SupplierMembership", entityId: membership.id,
        metadata: { supplierId: supplier.id, principalId: principal.id,
          role: input.role, capabilities: [...new Set(input.capabilities)].join(","),
          approvalRef: input.approvalRef }, createdAt: now },
    });
    await assertStaffAuthorizationFresh(tx, actor);
    return { membershipId: membership.id };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function revokeSupplierMembership(
  db: PrismaClient,
  input: { membershipId: string; authorization: StaffAuthorization },
): Promise<void> {
  if (!input.membershipId.trim()) {
    throw new SupplierMembershipRejectedError();
  }
  await db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, input.authorization, "SUPPLIER_MEMBER_MANAGE");
    const now = actor.checkedAt;
    if (actor.role !== "OWNER") throw new SupplierMembershipRejectedError();
    await tx.$queryRaw`SELECT id FROM "SupplierMembership" WHERE id = ${input.membershipId} FOR UPDATE`;
    const membership = await tx.supplierMembership.findUnique({ where: { id: input.membershipId },
      select: { id: true, status: true, supplierId: true, principalId: true } });
    if (!membership || membership.status !== "ACTIVE") throw new SupplierMembershipRejectedError();
    await tx.supplierMembership.update({ where: { id: membership.id },
      data: { status: "SUSPENDED", revokedAt: now, version: { increment: 1 } } });
    await tx.auditEvent.create({ data: { actorId: actor.staffUserId, action: "SUPPLIER_MEMBERSHIP_REVOKED",
      entityType: "SupplierMembership", entityId: membership.id,
      metadata: { supplierId: membership.supplierId, principalId: membership.principalId }, createdAt: now } });
    await assertStaffAuthorizationFresh(tx, actor);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

/** Advisory snapshot only; never use it as authority without bearer revalidation in the mutation transaction. */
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
