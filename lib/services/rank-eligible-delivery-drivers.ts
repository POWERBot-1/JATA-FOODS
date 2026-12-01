import { isIsolatedDeliveryTest } from "./delivery-test-containment";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { hasDeliveryStaffScope, isDeliveryTenantId } from "./delivery-tenant-scope";
import { isRecentMfaVerification } from "./staff-sessions";

export class DeliveryMatchingRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliveryMatchingRequestError";
  }
}

export interface RankedDeliveryDriver {
  driverId: string;
  fullName: string;
  phoneE164: string;
  vehicleType: string;
  vehicleRegistration: string;
  capacityKg: number;
  coldChainCapable: boolean;
  serviceLocality: string;
  score: number;
}

export async function rankEligibleDeliveryDrivers(
  db: PrismaClient,
  input: { deliveryId: string; tenantId: string; actorStaffUserId: string; staffSessionId: string; mfaVerifiedAt: Date; now?: Date },
): Promise<RankedDeliveryDriver[]> {
  if (!isIsolatedDeliveryTest()) throw new DeliveryMatchingRequestError("Delivery is unavailable");
  const now = input.now ?? new Date();
  if (!input.deliveryId.trim() || !isDeliveryTenantId(input.tenantId) || !input.actorStaffUserId.trim() || !input.staffSessionId.trim() ||
      !Number.isFinite(now.getTime()) || !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new DeliveryMatchingRequestError("A valid scoped staff session is required");
  }
  return db.$transaction(async (tx) => {
    const [session, actor] = await Promise.all([
      tx.staffSession.findUnique({ where: { id: input.staffSessionId } }),
      tx.staffUser.findUnique({ where: { id: input.actorStaffUserId }, include: { mfaCredential: true } }),
    ]);
    if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt || session.expiresAt <= now ||
        session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime() || !actor || actor.status !== "ACTIVE" ||
        !["OWNER", "OPERATIONS"].includes(actor.role) || !actor.mfaEnforced || !actor.mfaCredential?.enabledAt ||
        !actor.mfaCredential.verifiedAt || input.mfaVerifiedAt < actor.mfaCredential.enabledAt || input.mfaVerifiedAt < actor.mfaCredential.verifiedAt) {
      throw new DeliveryMatchingRequestError("Delivery matching is not authorized");
    }

  const delivery = await tx.delivery.findUnique({
    where: { id: input.deliveryId },
    select: {
      id: true,
      status: true,
      estimatedWeightKg: true,
      requiresColdChain: true,
      order: {
        select: {
          buyerId: true,
          status: true,
          deliverySite: { select: { county: true, locality: true } },
        },
      },
    },
  });
  if (!delivery || delivery.order.status !== "READY_FOR_DISPATCH" ||
      (delivery.status !== "PENDING" && delivery.status !== "ASSIGNED") ||
      !delivery.estimatedWeightKg || Number(delivery.estimatedWeightKg) <= 0) {
    throw new DeliveryMatchingRequestError("Delivery is not ready for driver matching");
  }

  if (!await hasDeliveryStaffScope(tx, input.tenantId, input.actorStaffUserId, delivery.order.buyerId, now)) throw new DeliveryMatchingRequestError("Delivery matching is not authorized");
  const activeAssignment = await tx.deliveryAssignment.findFirst({
    where: {
      deliveryId: delivery.id,
      OR: [
        { status: "ACCEPTED" },
        { status: "OFFERED", expiresAt: { gt: now } },
      ],
    },
    select: { id: true },
  });
  if (activeAssignment) {
    await tx.auditEvent.create({ data: { actorId: actor.id, action: "DELIVERY_DRIVER_MATCH_VIEWED", entityType: "Delivery", entityId: delivery.id,
      metadata: { tenantId: input.tenantId, count: 0 }, createdAt: now } });
    return [];
  }

  const site = delivery.order.deliverySite;
  const availabilityFreshAfter = new Date(now.getTime() - 10 * 60 * 1000);
  const drivers = await tx.deliveryDriver.findMany({
    where: {
      tenantScopes: { some: { tenantId: input.tenantId, active: true, expiresAt: { gt: now } } },
      status: "APPROVED",
      availabilityStatus: "AVAILABLE",
      availabilityConfirmedAt: { gt: availabilityFreshAfter },
      licenceValidUntil: { gt: now },
      insuranceValidUntil: { gt: now },
      foodHandlingValidUntil: { gt: now },
      capacityKg: { gte: delivery.estimatedWeightKg },
      ...(delivery.requiresColdChain ? { coldChainCapable: true } : {}),
      serviceAreas: {
        some: {
          county: site.county,
          isActive: true,
          OR: [{ locality: site.locality }, { locality: "*" }],
        },
      },
      OR: [
        { partnerId: null },
        {
          partner: {
            is: {
              status: "APPROVED",
              foodHandlingVerified: true,
              foodHandlingValidUntil: { gt: now },
              tenantScopes: { some: { tenantId: input.tenantId, active: true, expiresAt: { gt: now } } },
            },
          },
        },
      ],
      assignments: {
        none: {
          OR: [
            { status: "ACCEPTED" },
            { status: "OFFERED", expiresAt: { gt: now } },
          ],
        },
      },
    },
    select: {
      id: true,
      fullName: true,
      phoneE164: true,
      vehicleType: true,
      vehicleRegistration: true,
      capacityKg: true,
      coldChainCapable: true,
      availabilityConfirmedAt: true,
      serviceAreas: {
        where: { county: site.county, isActive: true },
        select: { locality: true },
      },
    },
    take: 100,
  });

  await tx.auditEvent.create({ data: { actorId: actor.id, action: "DELIVERY_DRIVER_MATCH_VIEWED", entityType: "Delivery", entityId: delivery.id,
    metadata: { tenantId: input.tenantId, count: drivers.length }, createdAt: now } });
  return drivers.map((driver) => {
    const capacityKg = Number(driver.capacityKg);
    const exactLocality = driver.serviceAreas.some((area) => area.locality === site.locality);
    const localityScore = exactLocality ? 100 : 75;
    const capacityRatio = Number(delivery.estimatedWeightKg) / capacityKg;
    const capacityScore = Math.max(0, Math.min(100, 100 - Math.max(0, 1 - capacityRatio) * 100));
    const minutesSinceAvailability = Math.max(0, (now.getTime() - (driver.availabilityConfirmedAt?.getTime() ?? 0)) / 60_000);
    const availabilityScore = Math.max(0, 100 - minutesSinceAvailability * 10);
    const score = Math.round((localityScore * 0.5 + capacityScore * 0.3 + availabilityScore * 0.2) * 100) / 100;
    return {
      driverId: driver.id,
      fullName: driver.fullName,
      phoneE164: driver.phoneE164,
      vehicleType: driver.vehicleType,
      vehicleRegistration: driver.vehicleRegistration,
      capacityKg,
      coldChainCapable: driver.coldChainCapable,
      serviceLocality: exactLocality ? site.locality : "*",
      score,
    };
  }).sort((a, b) =>
    b.score - a.score ||
    a.capacityKg - b.capacityKg ||
    a.driverId.localeCompare(b.driverId),
  );
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
