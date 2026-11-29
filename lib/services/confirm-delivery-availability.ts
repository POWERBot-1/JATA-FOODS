import { isIsolatedDeliveryTest } from "./delivery-test-containment";
import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isDeliveryTransactionConflict } from "./delivery-transaction-conflict";
import { isRecentMfaVerification } from "./staff-sessions";
import { hasDeliveryDriverScope, hasDeliveryStaffScope, isDeliveryTenantId } from "./delivery-tenant-scope";

export class DeliveryAvailabilityRejectedError extends Error {
  constructor() {
    super("Driver availability cannot be confirmed");
    this.name = "DeliveryAvailabilityRejectedError";
  }
}

/** Records a staff attestation; it does not contact a driver or make a dispatch. */
export async function confirmDeliveryAvailability(db: PrismaClient, input: {
  driverId: string;
  tenantId: string;
  actorStaffUserId: string;
  staffSessionId: string;
  mfaVerifiedAt: Date;
  driverConfirmed: true;
  idempotencyKey: string;
  now?: Date;
}): Promise<{ driverId: string; status: "AVAILABLE"; confirmedAt: string; replayed: boolean }> {
  if (!isIsolatedDeliveryTest()) throw new DeliveryAvailabilityRejectedError();
  const now = input.now ?? new Date();
  if (!isDeliveryTenantId(input.tenantId) || !input.driverId.trim() || !input.actorStaffUserId.trim() || !input.staffSessionId.trim() ||
      input.driverConfirmed !== true || !/^[A-Za-z0-9_-]{16,128}$/.test(input.idempotencyKey) ||
      !Number.isFinite(now.getTime()) || !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new DeliveryAvailabilityRejectedError();
  }
  const scope = `delivery-availability:${input.driverId}`;
  const requestHash = createHash("sha256").update(JSON.stringify({ tenantId: input.tenantId, driverId: input.driverId, actor: input.actorStaffUserId, session: input.staffSessionId, driverConfirmed: true })).digest("hex");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.$transaction(async (tx) => {
        const session = await tx.staffSession.findUnique({ where: { id: input.staffSessionId }, select: {
          staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true,
        } });
        const actor = await tx.staffUser.findUnique({ where: { id: input.actorStaffUserId }, select: {
          id: true, status: true, role: true, mfaEnforced: true,
          mfaCredential: { select: { verifiedAt: true, enabledAt: true } },
        } });
        if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt || session.expiresAt <= now ||
            session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime() || !actor || actor.status !== "ACTIVE" ||
            !["OWNER", "OPERATIONS"].includes(actor.role) || !actor.mfaEnforced ||
            !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
            input.mfaVerifiedAt < actor.mfaCredential.verifiedAt || input.mfaVerifiedAt < actor.mfaCredential.enabledAt) {
          throw new DeliveryAvailabilityRejectedError();
        }
        const driver = await tx.deliveryDriver.findUnique({ where: { id: input.driverId }, select: {
          status: true, availabilityStatus: true, licenceValidUntil: true, insuranceValidUntil: true,
          foodHandlingValidUntil: true, partnerId: true,
        } });
        if (!driver || !await hasDeliveryStaffScope(tx, input.tenantId, actor.id, undefined, now) ||
            !await hasDeliveryDriverScope(tx, input.tenantId, input.driverId, driver.partnerId, now)) throw new DeliveryAvailabilityRejectedError();
        const previous = await tx.idempotencyRecord.findUnique({ where: { scope_key: { scope, key: input.idempotencyKey } } });
        if (previous) {
          const response = previous.response;
          if (previous.requestHash !== requestHash || !previous.expiresAt || previous.expiresAt <= now ||
              !response || typeof response !== "object" || Array.isArray(response) ||
              response.driverId !== input.driverId || response.status !== "AVAILABLE" || typeof response.confirmedAt !== "string") {
            throw new DeliveryAvailabilityRejectedError();
          }
          return { driverId: input.driverId, status: "AVAILABLE" as const, confirmedAt: response.confirmedAt, replayed: true };
        }
        if (driver.status !== "APPROVED" || driver.availabilityStatus === "BUSY" ||
            !driver.licenceValidUntil || driver.licenceValidUntil <= now ||
            !driver.insuranceValidUntil || driver.insuranceValidUntil <= now ||
            !driver.foodHandlingValidUntil || driver.foodHandlingValidUntil <= now) throw new DeliveryAvailabilityRejectedError();
        if (driver.partnerId) {
          const partner = await tx.deliveryPartner.findUnique({ where: { id: driver.partnerId }, select: {
            status: true, foodHandlingVerified: true, foodHandlingValidUntil: true,
          } });
          if (!partner || partner.status !== "APPROVED" || !partner.foodHandlingVerified ||
              !partner.foodHandlingValidUntil || partner.foodHandlingValidUntil <= now) throw new DeliveryAvailabilityRejectedError();
        }
        const active = await tx.deliveryAssignment.findFirst({ where: { driverId: input.driverId, OR: [
          { status: "ACCEPTED" }, { status: "OFFERED", expiresAt: { gt: now } },
        ] }, select: { id: true } });
        if (active) throw new DeliveryAvailabilityRejectedError();
        await tx.deliveryDriver.update({ where: { id: input.driverId }, data: { availabilityStatus: "AVAILABLE", availabilityConfirmedAt: now } });
        const response = { driverId: input.driverId, status: "AVAILABLE" as const, confirmedAt: now.toISOString() };
        await tx.idempotencyRecord.create({ data: { scope, key: input.idempotencyKey, requestHash, response, expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000) } });
        await tx.auditEvent.create({ data: {
          actorId: actor.id, action: "DELIVERY_AVAILABILITY_CONFIRMED", entityType: "DeliveryDriver", entityId: input.driverId,
          metadata: { tenantId: input.tenantId, priorAvailability: driver.availabilityStatus, attestedByStaff: true }, createdAt: now,
        } });
        return { ...response, replayed: false };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if ((isDeliveryTransactionConflict(error) || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Delivery availability transaction retry limit exceeded");
}
