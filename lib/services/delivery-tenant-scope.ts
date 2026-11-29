import type { Prisma } from "@/generated/prisma/client";

/** Tenant selectors are untrusted. Call inside the same transaction as the operation. */
export function isDeliveryTenantId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export async function hasDeliveryStaffScope(tx: Prisma.TransactionClient, tenantId: string, staffId: string, buyerId: string | undefined, now: Date): Promise<boolean> {
  if (!isDeliveryTenantId(tenantId)) return false;
  const membership = await tx.deliveryEvidenceMembership.findUnique({
    where: { tenantId_staffId: { tenantId, staffId } },
    select: { active: true, canManageDelivery: true, deliveryGrantExpiresAt: true, tenant: { select: { buyerId: true } } },
  });
  return !!membership?.active && membership.canManageDelivery && !!membership.deliveryGrantExpiresAt && membership.deliveryGrantExpiresAt > now && (buyerId === undefined || membership.tenant.buyerId === buyerId);
}

export async function hasDeliveryDriverScope(tx: Prisma.TransactionClient, tenantId: string, driverId: string, partnerId: string | null, now: Date): Promise<boolean> {
  if (!isDeliveryTenantId(tenantId)) return false;
  const driver = await tx.deliveryTenantDriver.findUnique({ where: { tenantId_driverId: { tenantId, driverId } }, select: { active: true, expiresAt: true } });
  if (!driver?.active || !driver.expiresAt || driver.expiresAt <= now) return false;
  if (partnerId === null) return true;
  const partner = await tx.deliveryTenantPartner.findUnique({ where: { tenantId_partnerId: { tenantId, partnerId } }, select: { active: true, expiresAt: true } });
  return partner?.active === true && !!partner.expiresAt && partner.expiresAt > now;
}
