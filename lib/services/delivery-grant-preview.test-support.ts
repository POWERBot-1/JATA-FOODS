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
      // Inventory every existing grant, including unassigned drivers/partners and legacy null expiries.
      const [memberships, allDrivers, allPartners] = tenantId ? await Promise.all([
        tx.deliveryEvidenceMembership.findMany({ where: { tenantId }, take: 101, orderBy: { staffId: "asc" },
          select: { staffId: true, active: true, canManageDelivery: true, deliveryGrantExpiresAt: true, deliveryGrantVersion: true,
            canSubmit: true, submitGrantExpiresAt: true, submitGrantVersion: true, canReview: true, reviewGrantExpiresAt: true,
            reviewGrantVersion: true, canProvisionDelivery: true, provisionExpiresAt: true } }),
        tx.deliveryTenantDriver.findMany({ where: { tenantId }, take: 101, orderBy: { driverId: "asc" } }),
        tx.deliveryTenantPartner.findMany({ where: { tenantId }, take: 101, orderBy: { partnerId: "asc" } }),
      ]) : [[], [], []];
      if (memberships.length > 100 || allDrivers.length > 100 || allPartners.length > 100) throw new Error("Synthetic grant inventory limit exceeded");
      const status = (active: boolean, expiresAt: Date | null) => !active ? (expiresAt ? "INACTIVE_WITH_EXPIRY" : "INACTIVE") :
        !expiresAt ? "NULL_EXPIRY" : expiresAt <= now ? "EXPIRED" : "ACTIVE";
      const grants = [
        ...memberships.flatMap((m) => [
          { kind: "STAFF", subjectId: m.staffId, version: m.deliveryGrantVersion, status: status(m.active && m.canManageDelivery, m.deliveryGrantExpiresAt) },
          { kind: "EVIDENCE_SUBMIT", subjectId: m.staffId, version: m.submitGrantVersion, status: status(m.active && m.canSubmit, m.submitGrantExpiresAt) },
          { kind: "EVIDENCE_REVIEW", subjectId: m.staffId, version: m.reviewGrantVersion, status: status(m.active && m.canReview, m.reviewGrantExpiresAt) },
          { kind: "DELEGATOR", subjectId: m.staffId, version: null, status: status(m.active && m.canProvisionDelivery, m.provisionExpiresAt) },
        ]),
        ...allDrivers.map((g) => ({ kind: "DRIVER", subjectId: g.driverId, version: g.version, status: status(g.active, g.expiresAt) })),
        ...allPartners.map((g) => ({ kind: "PARTNER", subjectId: g.partnerId, version: g.version, status: status(g.active, g.expiresAt) })),
      ];
      return { buyerId, tenantId, needsBuyerTenant: !tenantId, deliveryIds: deliveries.map((delivery) => delivery.id),
        driversMissingActiveGrant: driverIds.filter((id) => !validDrivers.has(id)),
        partnersMissingActiveGrant: partnerIds.filter((id) => !validPartners.has(id)),
        grantInventory: grants, staffRequirements: "NOT_INFERRED", note: "Candidates require independent authorization; no writes or grants were performed." };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  } finally { await db.$disconnect(); }
}
