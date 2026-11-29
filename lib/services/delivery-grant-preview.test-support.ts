import { Prisma } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { isDeliveryTenantId } from "./delivery-tenant-scope";

/** Read-only diagnostic for the synthetic CI database only; not an authorization decision or backfill. */
export async function previewSyntheticDeliveryGrants(buyerId: string, now = new Date()) {
  const url = process.env.DATABASE_URL;
  if (process.env.NODE_ENV !== "test" || process.env.JATA_FOODS_INTEGRATION !== "1" ||
      url !== "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public" ||
      !isDeliveryTenantId(buyerId) || !Number.isFinite(now.getTime())) throw new Error("Synthetic preview unavailable");
  const db = createDbClient(url);
  try {
    return await db.$transaction(async (tx) => {
      const buyer = await tx.buyer.findUnique({ where: { id: buyerId }, select: { id: true, evidenceTenant: { select: { id: true } } } });
      if (!buyer) throw new Error("Synthetic buyer not found");
      const deliveries = await tx.delivery.findMany({ where: { order: { buyerId } }, take: 101, orderBy: { id: "asc" },
        select: { id: true, assignments: { take: 101, select: { driverId: true, driver: { select: { partnerId: true } } } } } });
      if (deliveries.length > 100 || deliveries.some((delivery) => delivery.assignments.length > 100)) throw new Error("Synthetic preview limit exceeded");
      const tenantId = buyer.evidenceTenant?.id ?? null;
      const driverIds = [...new Set(deliveries.flatMap((delivery) => delivery.assignments.map((assignment) => assignment.driverId)))].sort();
      const partnerIds = [...new Set(deliveries.flatMap((delivery) => delivery.assignments.flatMap((assignment) => assignment.driver.partnerId ? [assignment.driver.partnerId] : [])))].sort();
      const [drivers, partners] = tenantId ? await Promise.all([
        tx.deliveryTenantDriver.findMany({ where: { tenantId, driverId: { in: driverIds }, active: true, expiresAt: { gt: now } }, select: { driverId: true } }),
        tx.deliveryTenantPartner.findMany({ where: { tenantId, partnerId: { in: partnerIds }, active: true, expiresAt: { gt: now } }, select: { partnerId: true } }),
      ]) : [[], []];
      const validDrivers = new Set(drivers.map((grant) => grant.driverId));
      const validPartners = new Set(partners.map((grant) => grant.partnerId));
      return { buyerId, tenantId, needsBuyerTenant: !tenantId, deliveryIds: deliveries.map((delivery) => delivery.id),
        driversMissingActiveGrant: driverIds.filter((id) => !validDrivers.has(id)),
        partnersMissingActiveGrant: partnerIds.filter((id) => !validPartners.has(id)),
        staffRequirements: "NOT_INFERRED", note: "Candidates require independent authorization; no writes or grants were performed." };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  } finally { await db.$disconnect(); }
}
