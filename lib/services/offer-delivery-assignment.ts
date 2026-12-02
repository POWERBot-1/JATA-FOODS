import { isIsolatedDeliveryTest } from "./delivery-test-containment";
import { createHash, randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isDeliveryTransactionConflict } from "./delivery-transaction-conflict";
import { isRecentMfaVerification } from "./staff-sessions";
import { hasDeliveryDriverScope, hasDeliveryStaffScope, isDeliveryTenantId } from "./delivery-tenant-scope";

export class DeliveryAssignmentRejectedError extends Error {
  constructor(message = "Delivery assignment is not eligible or not authorized") {
    super(message);
    this.name = "DeliveryAssignmentRejectedError";
  }
}

export async function offerDeliveryAssignment(
  db: PrismaClient,
  input: {
    deliveryId: string;
    tenantId: string;
    driverId: string;
    actorStaffUserId: string;
    staffSessionId: string;
    mfaVerifiedAt: Date;
    now?: Date;
  },
): Promise<{ assignmentId: string; responseToken: string; expiresAt: Date }> {
  if (!isIsolatedDeliveryTest()) throw new DeliveryAssignmentRejectedError();
  const now = input.now ?? new Date();
  if (!isDeliveryTenantId(input.tenantId) || !input.deliveryId.trim() || !input.driverId.trim() || !input.actorStaffUserId.trim() ||
      !input.staffSessionId.trim() || !Number.isFinite(now.getTime()) ||
      !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new DeliveryAssignmentRejectedError("Delivery, driver, active staff session and recent MFA are required");
  }

  const responseToken = randomBytes(24).toString("base64url");
  const responseTokenHash = createHash("sha256").update(responseToken).digest("hex");
  const expiresAt = new Date(now.getTime() + 5 * 60 * 1000);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(async (tx) => {
        const session = await tx.staffSession.findUnique({
          where: { id: input.staffSessionId },
          select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true },
        });
        if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
            session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
          throw new DeliveryAssignmentRejectedError();
        }

        const actor = await tx.staffUser.findUnique({
          where: { id: input.actorStaffUserId },
          select: {
            id: true,
            status: true,
            role: true,
            mfaEnforced: true,
            mfaCredential: { select: { verifiedAt: true, enabledAt: true } },
          },
        });
        if (!actor || actor.status !== "ACTIVE" || !actor.mfaEnforced ||
            !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
            input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
            input.mfaVerifiedAt < actor.mfaCredential.enabledAt ||
            (actor.role !== "OWNER" && actor.role !== "OPERATIONS")) {
          throw new DeliveryAssignmentRejectedError();
        }

        // Serialize competing offers on both shared authority rows before checking active assignments.
        // Every offer/response transaction acquires these locks in delivery-then-driver order.
        await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "Delivery" WHERE "id" = ${input.deliveryId} FOR UPDATE`);
        await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "DeliveryDriver" WHERE "id" = ${input.driverId} FOR UPDATE`);

        const delivery = await tx.delivery.findUnique({
          where: { id: input.deliveryId },
          select: {
            id: true,
            status: true,
            estimatedWeightKg: true,
            requiresColdChain: true,
            order: { select: { buyerId: true, status: true, deliverySite: { select: { county: true, locality: true } } } },
          },
        });
        if (!delivery || delivery.order.status !== "READY_FOR_DISPATCH" ||
            (delivery.status !== "PENDING" && delivery.status !== "ASSIGNED") ||
            !delivery.estimatedWeightKg || Number(delivery.estimatedWeightKg) <= 0) {
          throw new DeliveryAssignmentRejectedError("Delivery is not ready for assignment");
        }

        if (!await hasDeliveryStaffScope(tx, input.tenantId, actor.id, delivery.order.buyerId, now)) throw new DeliveryAssignmentRejectedError();

        const activeDeliveryAssignment = await tx.deliveryAssignment.findFirst({
          where: {
            deliveryId: delivery.id,
            OR: [{ status: "ACCEPTED" }, { status: "OFFERED", expiresAt: { gt: now } }],
          },
          select: { id: true },
        });
        if (activeDeliveryAssignment) throw new DeliveryAssignmentRejectedError("Delivery already has an active assignment offer");

        const driver = await tx.deliveryDriver.findUnique({
          where: { id: input.driverId },
          select: {
            id: true,
            status: true,
            availabilityStatus: true,
            availabilityConfirmedAt: true,
            capacityKg: true,
            coldChainCapable: true,
            licenceValidUntil: true,
            insuranceValidUntil: true,
            foodHandlingValidUntil: true,
            partnerId: true,
            serviceAreas: { where: { county: delivery.order.deliverySite.county, isActive: true }, select: { locality: true } },
          },
        });
        if (!driver || driver.status !== "APPROVED" || driver.availabilityStatus !== "AVAILABLE" ||
            !driver.availabilityConfirmedAt || driver.availabilityConfirmedAt <= new Date(now.getTime() - 10 * 60 * 1000) ||
            !driver.licenceValidUntil || driver.licenceValidUntil <= now ||
            !driver.insuranceValidUntil || driver.insuranceValidUntil <= now ||
            !driver.foodHandlingValidUntil || driver.foodHandlingValidUntil <= now ||
            Number(driver.capacityKg) < Number(delivery.estimatedWeightKg) ||
            (delivery.requiresColdChain && !driver.coldChainCapable) ||
            !driver.serviceAreas.some((area) => area.locality === delivery.order.deliverySite.locality || area.locality === "*")) {
          throw new DeliveryAssignmentRejectedError("Driver is unavailable, outside the service area or missing current qualifications");
        }

        if (!await hasDeliveryDriverScope(tx, input.tenantId, driver.id, driver.partnerId, now)) throw new DeliveryAssignmentRejectedError();

        if (driver.partnerId) {
          const partner = await tx.deliveryPartner.findUnique({
            where: { id: driver.partnerId },
            select: { status: true, foodHandlingVerified: true, foodHandlingValidUntil: true },
          });
          if (!partner || partner.status !== "APPROVED" || !partner.foodHandlingVerified ||
              !partner.foodHandlingValidUntil || partner.foodHandlingValidUntil <= now) {
            throw new DeliveryAssignmentRejectedError("Driver's delivery partner is not approved");
          }
        }

        const activeDriverAssignment = await tx.deliveryAssignment.findFirst({
          where: {
            driverId: driver.id,
            OR: [{ status: "ACCEPTED" }, { status: "OFFERED", expiresAt: { gt: now } }],
          },
          select: { id: true },
        });
        if (activeDriverAssignment) throw new DeliveryAssignmentRejectedError("Driver already has an active assignment");

        const assignment = await tx.deliveryAssignment.create({
          data: {
            deliveryId: delivery.id,
            driverId: driver.id,
            status: "OFFERED",
            responseTokenHash,
            responseTokenExpiresAt: expiresAt,
            offeredAt: now,
            expiresAt,
          },
          select: { id: true },
        });
        await tx.delivery.update({
          where: { id: delivery.id },
          data: { status: "ASSIGNED", driverReference: driver.id },
        });
        await tx.deliveryTrackingEvent.create({
          data: {
            deliveryId: delivery.id,
            assignmentId: assignment.id,
            driverId: driver.id,
            status: "ASSIGNED",
            locality: delivery.order.deliverySite.locality,
            noteCode: "DRIVER_OFFERED",
            occurredAt: now,
            recordedAt: now,
          },
        });
        await tx.auditEvent.create({
          data: {
            actorId: actor.id,
            action: "DELIVERY_ASSIGNMENT_OFFERED",
            entityType: "DeliveryAssignment",
            entityId: assignment.id,
            metadata: { tenantId: input.tenantId, deliveryId: delivery.id, driverId: driver.id, expiresAt: expiresAt.toISOString() },
            createdAt: now,
          },
        });
        return { assignmentId: assignment.id, responseToken, expiresAt };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (isDeliveryTransactionConflict(error) && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Delivery assignment offer transaction retry limit exceeded");
}
