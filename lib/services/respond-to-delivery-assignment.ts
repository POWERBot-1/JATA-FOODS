import { createHash, timingSafeEqual } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";

export class DeliveryAssignmentResponseRejectedError extends Error {
  constructor(message = "Delivery assignment response is invalid or no longer available") {
    super(message);
    this.name = "DeliveryAssignmentResponseRejectedError";
  }
}

export async function respondToDeliveryAssignment(
  db: PrismaClient,
  input: {
    assignmentId: string;
    responseToken: string;
    decision: "ACCEPT" | "DECLINE";
    now?: Date;
  },
): Promise<{ assignmentId: string; deliveryId: string; status: "ACCEPTED" | "DECLINED" | "EXPIRED" }> {
  const now = input.now ?? new Date();
  if (!input.assignmentId.trim() || !/^[A-Za-z0-9_-]{32,64}$/.test(input.responseToken) ||
      (input.decision !== "ACCEPT" && input.decision !== "DECLINE") ||
      !Number.isFinite(now.getTime())) {
    throw new DeliveryAssignmentResponseRejectedError();
  }
  const suppliedHash = Buffer.from(createHash("sha256").update(input.responseToken).digest("hex"), "hex");

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(async (tx) => {
        const assignment = await tx.deliveryAssignment.findUnique({
          where: { id: input.assignmentId },
          select: {
            id: true,
            status: true,
            expiresAt: true,
            responseTokenHash: true,
            responseTokenExpiresAt: true,
            deliveryId: true,
            driverId: true,
            delivery: {
              select: {
                id: true,
                status: true,
                driverReference: true,
                estimatedWeightKg: true,
                requiresColdChain: true,
                order: {
                  select: {
                    status: true,
                    deliverySite: { select: { county: true, locality: true } },
                  },
                },
              },
            },
            driver: {
              select: {
                id: true,
                status: true,
                availabilityStatus: true,
                capacityKg: true,
                coldChainCapable: true,
                availabilityConfirmedAt: true,
                licenceValidUntil: true,
                insuranceValidUntil: true,
                foodHandlingValidUntil: true,
                partnerId: true,
                serviceAreas: { select: { county: true, locality: true, isActive: true } },
              },
            },
          },
        });
        if (!assignment || !assignment.responseTokenHash || !assignment.responseTokenExpiresAt) {
          throw new DeliveryAssignmentResponseRejectedError();
        }
        const storedHash = Buffer.from(assignment.responseTokenHash, "hex");
        if (storedHash.length !== suppliedHash.length || !timingSafeEqual(storedHash, suppliedHash)) {
          throw new DeliveryAssignmentResponseRejectedError();
        }
        if (assignment.status !== "OFFERED") {
          // The hash is a bounded retry proof, not a reusable authorization token.
          // Only the original decision may be replayed, and only within its original lifetime.
          if (assignment.responseTokenExpiresAt > now && assignment.expiresAt > now) {
            if (assignment.status === "ACCEPTED" && input.decision === "ACCEPT") {
              return { assignmentId: assignment.id, deliveryId: assignment.deliveryId, status: "ACCEPTED" as const };
            }
            if (assignment.status === "DECLINED" && input.decision === "DECLINE") {
              return { assignmentId: assignment.id, deliveryId: assignment.deliveryId, status: "DECLINED" as const };
            }
          }
          throw new DeliveryAssignmentResponseRejectedError();
        }

        if (assignment.expiresAt <= now || assignment.responseTokenExpiresAt <= now) {
          await tx.deliveryAssignment.update({
            where: { id: assignment.id },
            data: { status: "EXPIRED", respondedAt: now, responseTokenHash: null, responseTokenExpiresAt: null },
          });
          // A newer offer may already exist. An old token must never reset its delivery.
          const replacement = await tx.deliveryAssignment.findFirst({
            where: {
              deliveryId: assignment.deliveryId,
              id: { not: assignment.id },
              OR: [{ status: "ACCEPTED" }, { status: "OFFERED", expiresAt: { gt: now } }],
            },
            select: { id: true },
          });
          const releaseDelivery = !replacement && assignment.delivery.status === "ASSIGNED" &&
            assignment.delivery.driverReference === assignment.driverId;
          if (releaseDelivery) {
            await tx.delivery.update({
              where: { id: assignment.deliveryId },
              data: { status: "PENDING", driverReference: null },
            });
          }
          await tx.deliveryTrackingEvent.create({
            data: {
              deliveryId: assignment.deliveryId,
              assignmentId: assignment.id,
              driverId: assignment.driverId,
              status: releaseDelivery ? "PENDING" : assignment.delivery.status,
              noteCode: "DRIVER_OFFER_EXPIRED",
              occurredAt: now,
              recordedAt: now,
            },
          });
          await tx.auditEvent.create({
            data: {
              action: "DELIVERY_ASSIGNMENT_EXPIRED",
              entityType: "DeliveryAssignment",
              entityId: assignment.id,
              metadata: { deliveryId: assignment.deliveryId, driverId: assignment.driverId },
              createdAt: now,
            },
          });
          return { assignmentId: assignment.id, deliveryId: assignment.deliveryId, status: "EXPIRED" as const };
        }

        if (input.decision === "DECLINE") {
          if (assignment.delivery.status !== "ASSIGNED" || assignment.delivery.driverReference !== assignment.driverId) {
            throw new DeliveryAssignmentResponseRejectedError();
          }
          await tx.deliveryAssignment.update({
            where: { id: assignment.id },
            data: { status: "DECLINED", respondedAt: now },
          });
          await tx.delivery.update({
            where: { id: assignment.deliveryId },
            data: { status: "PENDING", driverReference: null },
          });
          await tx.deliveryTrackingEvent.create({
            data: {
              deliveryId: assignment.deliveryId,
              assignmentId: assignment.id,
              driverId: assignment.driverId,
              status: "PENDING",
              noteCode: "DRIVER_DECLINED",
              occurredAt: now,
              recordedAt: now,
            },
          });
          await tx.auditEvent.create({
            data: {
              action: "DELIVERY_ASSIGNMENT_DECLINED",
              entityType: "DeliveryAssignment",
              entityId: assignment.id,
              metadata: { deliveryId: assignment.deliveryId, driverId: assignment.driverId },
              createdAt: now,
            },
          });
          return { assignmentId: assignment.id, deliveryId: assignment.deliveryId, status: "DECLINED" as const };
        }

        const site = assignment.delivery.order.deliverySite;
        const driver = assignment.driver;
        const validServiceArea = driver.serviceAreas.some((area) =>
          area.isActive && area.county === site.county && (area.locality === site.locality || area.locality === "*"));
        if (assignment.delivery.status !== "ASSIGNED" || assignment.delivery.driverReference !== driver.id ||
            assignment.delivery.order.status !== "READY_FOR_DISPATCH" ||
            driver.status !== "APPROVED" || driver.availabilityStatus !== "AVAILABLE" ||
            !driver.availabilityConfirmedAt || driver.availabilityConfirmedAt <= new Date(now.getTime() - 10 * 60 * 1000) ||
            !driver.licenceValidUntil || driver.licenceValidUntil <= now ||
            !driver.insuranceValidUntil || driver.insuranceValidUntil <= now ||
            !driver.foodHandlingValidUntil || driver.foodHandlingValidUntil <= now ||
            !assignment.delivery.estimatedWeightKg ||
            Number(driver.capacityKg) < Number(assignment.delivery.estimatedWeightKg) ||
            (assignment.delivery.requiresColdChain && !driver.coldChainCapable) || !validServiceArea) {
          throw new DeliveryAssignmentResponseRejectedError("Driver or delivery eligibility changed after the offer was issued");
        }

        if (driver.partnerId) {
          const partner = await tx.deliveryPartner.findUnique({
            where: { id: driver.partnerId },
            select: { status: true, foodHandlingVerified: true, foodHandlingValidUntil: true },
          });
          if (!partner || partner.status !== "APPROVED" || !partner.foodHandlingVerified ||
              !partner.foodHandlingValidUntil || partner.foodHandlingValidUntil <= now) {
            throw new DeliveryAssignmentResponseRejectedError("Delivery partner verification is no longer current");
          }
        }

        const otherActive = await tx.deliveryAssignment.findFirst({
          where: {
            id: { not: assignment.id },
            OR: [
              { deliveryId: assignment.deliveryId, status: "ACCEPTED" },
              { driverId: assignment.driverId, status: "ACCEPTED" },
              { driverId: assignment.driverId, status: "OFFERED", expiresAt: { gt: now } },
            ],
          },
          select: { id: true },
        });
        if (otherActive) throw new DeliveryAssignmentResponseRejectedError("Delivery or driver already has an active assignment");

        const availabilityUpdated = await tx.deliveryDriver.updateMany({
          where: { id: driver.id, status: "APPROVED", availabilityStatus: "AVAILABLE" },
          data: { availabilityStatus: "BUSY" },
        });
        if (availabilityUpdated.count !== 1) throw new DeliveryAssignmentResponseRejectedError();

        await tx.deliveryAssignment.update({
          where: { id: assignment.id },
          data: {
            status: "ACCEPTED",
            acceptedAt: now,
            respondedAt: now,
          },
        });
        await tx.delivery.update({
          where: { id: assignment.deliveryId },
          data: { status: "ACCEPTED", driverReference: driver.id },
        });
        await tx.deliveryTrackingEvent.create({
          data: {
            deliveryId: assignment.deliveryId,
            assignmentId: assignment.id,
            driverId: driver.id,
            status: "ACCEPTED",
            locality: site.locality,
            noteCode: "DRIVER_ACCEPTED",
            occurredAt: now,
            recordedAt: now,
          },
        });
        await tx.auditEvent.create({
          data: {
            action: "DELIVERY_ASSIGNMENT_ACCEPTED",
            entityType: "DeliveryAssignment",
            entityId: assignment.id,
            metadata: { deliveryId: assignment.deliveryId, driverId: driver.id },
            createdAt: now,
          },
        });
        return { assignmentId: assignment.id, deliveryId: assignment.deliveryId, status: "ACCEPTED" as const };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034" && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Delivery assignment response transaction retry limit exceeded");
}
