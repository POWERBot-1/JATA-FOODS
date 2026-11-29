import { isIsolatedDeliveryTest } from "./delivery-test-containment";
import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isDeliveryTransactionConflict } from "./delivery-transaction-conflict";
import { verifyDeliveryProofAttestation } from "./delivery-proof-attestation";
import { isRecentMfaVerification } from "./staff-sessions";
import { hasDeliveryDriverScope, hasDeliveryStaffScope, isDeliveryTenantId } from "./delivery-tenant-scope";

type Action =
  | { action: "PICK_UP" }
  | { action: "IN_TRANSIT" }
  | { action: "COMPLETE"; proofOfDeliveryRef: string; recipientAcknowledged: true }
  | { action: "CANCEL"; reasonCode: "DRIVER_UNAVAILABLE" | "DISPATCH_ERROR" | "OTHER" }
  | { action: "FAIL"; reasonCode: "CUSTOMER_UNAVAILABLE" | "DAMAGED" | "OTHER" }
  | { action: "RETURN"; returnEvidenceRef: string; goodsReturnedConfirmed: true };

export class DeliveryTransitionRejectedError extends Error {
  constructor() {
    super("Delivery transition is not authorized or not valid in its current state");
    this.name = "DeliveryTransitionRejectedError";
  }
}

/** Staff-attested progress; no messages, payments, inventory or external dispatch occur here. */
export async function transitionDelivery(db: PrismaClient, input: Action & {
  assignmentId: string;
  deliveryId: string;
  tenantId: string;
  actorStaffUserId: string;
  staffSessionId: string;
  mfaVerifiedAt: Date;
  now?: Date;
}): Promise<{ assignmentId: string; deliveryId: string; status: string; replayed: boolean }> {
  if (!isIsolatedDeliveryTest()) throw new DeliveryTransitionRejectedError();
  const now = input.now ?? new Date();
  if (!isDeliveryTenantId(input.tenantId) || !input.assignmentId.trim() || !input.deliveryId.trim() || !input.actorStaffUserId.trim() || !input.staffSessionId.trim() ||
      !Number.isFinite(now.getTime()) || !isRecentMfaVerification(input.mfaVerifiedAt, now) ||
      !["PICK_UP", "IN_TRANSIT", "COMPLETE", "CANCEL", "FAIL", "RETURN"].includes(input.action)) {
    throw new DeliveryTransitionRejectedError();
  }
  const proof = input.action === "COMPLETE" && input.recipientAcknowledged === true
    ? verifyDeliveryProofAttestation(input.proofOfDeliveryRef, now) : null;
  if (input.action === "COMPLETE" && (!proof || proof.deliveryId !== input.deliveryId || proof.assignmentId !== input.assignmentId)) {
    throw new DeliveryTransitionRejectedError();
  }
  if ((input.action === "CANCEL" && !["DRIVER_UNAVAILABLE", "DISPATCH_ERROR", "OTHER"].includes(input.reasonCode)) ||
      (input.action === "FAIL" && !["CUSTOMER_UNAVAILABLE", "DAMAGED", "OTHER"].includes(input.reasonCode))) {
    throw new DeliveryTransitionRejectedError();
  }
  if (input.action === "RETURN" && (input.goodsReturnedConfirmed !== true || typeof input.returnEvidenceRef !== "string" ||
      !/^[A-Za-z0-9/_ .-]{8,512}$/.test(input.returnEvidenceRef) ||
      input.returnEvidenceRef.trim() !== input.returnEvidenceRef)) throw new DeliveryTransitionRejectedError();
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
        if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
            session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime() ||
            !actor || actor.status !== "ACTIVE" || !["OWNER", "OPERATIONS"].includes(actor.role) || !actor.mfaEnforced ||
            !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
            input.mfaVerifiedAt < actor.mfaCredential.verifiedAt || input.mfaVerifiedAt < actor.mfaCredential.enabledAt) {
          throw new DeliveryTransitionRejectedError();
        }
        const assignment = await tx.deliveryAssignment.findUnique({ where: { id: input.assignmentId }, select: {
          id: true, status: true, driverId: true, deliveryId: true,
          driver: { select: { partnerId: true } },
          delivery: { select: { id: true, status: true, driverReference: true, proofOfDeliveryRef: true, orderId: true, order: { select: { status: true, buyerId: true } } } },
        } });
        if (!assignment || assignment.deliveryId !== input.deliveryId) throw new DeliveryTransitionRejectedError();
        const delivery = assignment.delivery;
        if (!await hasDeliveryStaffScope(tx, input.tenantId, input.actorStaffUserId, delivery.order.buyerId, now) ||
            !await hasDeliveryDriverScope(tx, input.tenantId, assignment.driverId, assignment.driver.partnerId, now)) throw new DeliveryTransitionRejectedError();
        if (input.action === "COMPLETE" && (!proof || proof.buyerId !== delivery.order.buyerId)) throw new DeliveryTransitionRejectedError();
        const result = (status: string, replayed: boolean) => ({ assignmentId: assignment.id, deliveryId: assignment.deliveryId, status, replayed });
        // Replays do not touch a newer assignment or emit duplicate tracking/audit events.
        if (input.action === "CANCEL" && assignment.status === "CANCELLED") {
          const event = await tx.auditEvent.findFirst({ where: { entityType: "DeliveryAssignment", entityId: assignment.id, action: "DELIVERY_CANCEL" }, select: { metadata: true } });
          const metadata = event?.metadata;
          if (metadata && typeof metadata === "object" && !Array.isArray(metadata) && metadata.reasonCode === input.reasonCode) return result("CANCELLED", true);
          throw new DeliveryTransitionRejectedError();
        }
        if (input.action === "COMPLETE" && proof && assignment.status === "COMPLETED" && delivery.status === "DELIVERED" &&
            delivery.proofOfDeliveryRef === `mock-attestation:${proof.tokenDigest}`) return result("DELIVERED", true);
        if (input.action === "PICK_UP" && assignment.status === "ACCEPTED" && delivery.status === "PICKED_UP") return result("PICKED_UP", true);
        if (input.action === "IN_TRANSIT" && assignment.status === "ACCEPTED" && delivery.status === "IN_TRANSIT") return result("IN_TRANSIT", true);
        if (input.action === "FAIL" && assignment.status === "ACCEPTED" && delivery.status === "FAILED") {
          const event = await tx.auditEvent.findFirst({ where: { entityType: "DeliveryAssignment", entityId: assignment.id, action: "DELIVERY_FAIL" }, select: { metadata: true } });
          if (event?.metadata && typeof event.metadata === "object" && !Array.isArray(event.metadata) && event.metadata.reasonCode === input.reasonCode) return result("FAILED", true);
          throw new DeliveryTransitionRejectedError();
        }
        if (input.action === "RETURN" && assignment.status === "CANCELLED" && delivery.status === "RETURNED") {
          const event = await tx.auditEvent.findFirst({ where: { entityType: "DeliveryAssignment", entityId: assignment.id, action: "DELIVERY_RETURN" }, select: { metadata: true } });
          const hash = createHash("sha256").update(input.returnEvidenceRef).digest("hex");
          if (event?.metadata && typeof event.metadata === "object" && !Array.isArray(event.metadata) && event.metadata.returnEvidenceHash === hash) return result("RETURNED", true);
          throw new DeliveryTransitionRejectedError();
        }
        if (delivery.driverReference !== assignment.driverId) throw new DeliveryTransitionRejectedError();

        let next: "PENDING" | "PICKED_UP" | "IN_TRANSIT" | "DELIVERED" | "FAILED" | "RETURNED";
        if (input.action === "CANCEL") {
          if (!((assignment.status === "OFFERED" && delivery.status === "ASSIGNED") ||
                (assignment.status === "ACCEPTED" && delivery.status === "ACCEPTED")) ||
              delivery.order.status !== "READY_FOR_DISPATCH") throw new DeliveryTransitionRejectedError();
          next = "PENDING";
        } else if (input.action === "PICK_UP") {
          if (assignment.status !== "ACCEPTED" || delivery.status !== "ACCEPTED" || delivery.order.status !== "READY_FOR_DISPATCH") throw new DeliveryTransitionRejectedError();
          next = "PICKED_UP";
        } else if (input.action === "IN_TRANSIT") {
          if (assignment.status !== "ACCEPTED" || delivery.status !== "PICKED_UP" || delivery.order.status !== "DISPATCHED") throw new DeliveryTransitionRejectedError();
          next = "IN_TRANSIT";
        } else if (input.action === "COMPLETE") {
          if (assignment.status !== "ACCEPTED" || delivery.status !== "IN_TRANSIT" || delivery.order.status !== "DISPATCHED") throw new DeliveryTransitionRejectedError();
          next = "DELIVERED";
        } else if (input.action === "FAIL") {
          if (assignment.status !== "ACCEPTED" || !["PICKED_UP", "IN_TRANSIT"].includes(delivery.status) || delivery.order.status !== "DISPATCHED") throw new DeliveryTransitionRejectedError();
          next = "FAILED";
        } else {
          if (assignment.status !== "ACCEPTED" || delivery.status !== "FAILED" || delivery.order.status !== "DISPATCHED") throw new DeliveryTransitionRejectedError();
          next = "RETURNED";
        }

        if (input.action === "COMPLETE" && proof) {
          const existingProof = await tx.idempotencyRecord.findUnique({ where: { scope_key: { scope: "delivery-proof-attestation", key: proof.nonce } }, select: { id: true } });
          if (existingProof) throw new DeliveryTransitionRejectedError();
          await tx.idempotencyRecord.create({ data: { scope: "delivery-proof-attestation", key: proof.nonce,
            requestHash: proof.tokenDigest, expiresAt: new Date(proof.expiresAt),
            response: { deliveryId: assignment.deliveryId, assignmentId: assignment.id, buyerId: proof.buyerId, evidenceDigest: proof.evidenceDigest } } });
        }
        if ((input.action === "CANCEL" && assignment.status === "ACCEPTED") || input.action === "COMPLETE" || input.action === "RETURN") {
          const other = await tx.deliveryAssignment.findFirst({ where: { id: { not: assignment.id }, driverId: assignment.driverId, status: "ACCEPTED" }, select: { id: true } });
          if (other) throw new DeliveryTransitionRejectedError();
          // A driver must explicitly reconfirm availability after a job; do not revive suspended drivers.
          await tx.deliveryDriver.updateMany({ where: { id: assignment.driverId, availabilityStatus: "BUSY" }, data: { availabilityStatus: "UNAVAILABLE", availabilityConfirmedAt: null } });
        }
        if (input.action === "CANCEL" || input.action === "COMPLETE" || input.action === "RETURN") {
          await tx.deliveryAssignment.update({ where: { id: assignment.id }, data: {
            status: input.action === "COMPLETE" ? "COMPLETED" : "CANCELLED",
            ...(input.action === "COMPLETE" || input.action === "RETURN" ? { completedAt: now } : {}),
            responseTokenHash: null, responseTokenExpiresAt: null,
          } });
        }
        await tx.delivery.update({ where: { id: delivery.id }, data: {
          status: next,
          ...(input.action === "CANCEL" ? { driverReference: null } : {}),
          ...(input.action === "PICK_UP" ? { dispatchedAt: now } : {}),
          ...(input.action === "COMPLETE" && proof ? { deliveredAt: now, proofOfDeliveryRef: `mock-attestation:${proof.tokenDigest}` } : {}),
        } });
        if (input.action === "PICK_UP" || input.action === "COMPLETE") {
          await tx.customerOrder.update({ where: { id: delivery.orderId }, data: { status: input.action === "PICK_UP" ? "DISPATCHED" : "DELIVERED" } });
        }
        await tx.deliveryTrackingEvent.create({ data: {
          deliveryId: assignment.deliveryId, assignmentId: assignment.id, driverId: assignment.driverId, status: next,
          noteCode: `STAFF_${input.action}`, occurredAt: now, recordedAt: now,
          // A signed mock attestation is not an independently verified recipient acknowledgement.
          ...(input.action === "COMPLETE" && proof ? { proofOfDeliveryRef: `mock-attestation:${proof.tokenDigest}`, recipientAcknowledged: false } : {}),
        } });
        await tx.auditEvent.create({ data: {
          actorId: actor.id, action: `DELIVERY_${input.action}`, entityType: "DeliveryAssignment", entityId: assignment.id,
          metadata: { tenantId: input.tenantId, deliveryId: assignment.deliveryId, driverId: assignment.driverId, fromStatus: delivery.status, toStatus: next,
            ...(input.action === "CANCEL" || input.action === "FAIL" ? { reasonCode: input.reasonCode } : {}),
            ...(input.action === "RETURN" ? { returnEvidenceHash: createHash("sha256").update(input.returnEvidenceRef).digest("hex"), attestedReturned: true } : {}),
            ...(input.action === "COMPLETE" && proof ? { proofKind: "MOCK_SIGNED_ATTESTATION", evidenceDigest: proof.evidenceDigest, proofDigest: proof.tokenDigest } : {}) }, createdAt: now,
        } });
        return result(next, false);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if ((isDeliveryTransactionConflict(error) || (input.action === "COMPLETE" && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Delivery transition retry limit exceeded");
}
