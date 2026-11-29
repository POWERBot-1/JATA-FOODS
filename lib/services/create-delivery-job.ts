import { isIsolatedDeliveryTest } from "./delivery-test-containment";
import { randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isDeliveryTransactionConflict } from "./delivery-transaction-conflict";
import { isRecentMfaVerification } from "./staff-sessions";
import { hasDeliveryStaffScope, isDeliveryTenantId } from "./delivery-tenant-scope";

export class DeliveryJobRejectedError extends Error {
  constructor(message = "Delivery job cannot be created in the current order state") {
    super(message);
    this.name = "DeliveryJobRejectedError";
  }
}

export async function createDeliveryJob(
  db: PrismaClient,
  input: {
    orderId: string;
    tenantId: string;
    actorStaffUserId: string;
    staffSessionId: string;
    mfaVerifiedAt: Date;
    now?: Date;
  },
): Promise<{
  deliveryId: string;
  trackingReference: string;
  estimatedWeightKg: string;
  requiresColdChain: boolean;
  replayed: boolean;
}> {
  if (!isIsolatedDeliveryTest()) throw new DeliveryJobRejectedError();
  const now = input.now ?? new Date();
  if (!isDeliveryTenantId(input.tenantId) || !input.orderId.trim() || !input.actorStaffUserId.trim() || !input.staffSessionId.trim() ||
      !Number.isFinite(now.getTime()) || !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new DeliveryJobRejectedError("Order, active staff session and recent MFA are required");
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(async (tx) => {
        const session = await tx.staffSession.findUnique({
          where: { id: input.staffSessionId },
          select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true },
        });
        if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
            session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
          throw new DeliveryJobRejectedError();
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
          throw new DeliveryJobRejectedError();
        }

        const ownership = await tx.customerOrder.findUnique({ where: { id: input.orderId }, select: { buyerId: true } });
        if (!ownership || !await hasDeliveryStaffScope(tx, input.tenantId, actor.id, ownership.buyerId, now)) throw new DeliveryJobRejectedError();

        const existing = await tx.delivery.findUnique({
          where: { orderId: input.orderId },
          select: { id: true, trackingReference: true, estimatedWeightKg: true, requiresColdChain: true },
        });
        if (existing) {
          if (!existing.trackingReference || !existing.estimatedWeightKg) throw new Error("Existing delivery job is incomplete");
          return {
            deliveryId: existing.id,
            trackingReference: existing.trackingReference,
            estimatedWeightKg: existing.estimatedWeightKg.toString(),
            requiresColdChain: existing.requiresColdChain,
            replayed: true,
          };
        }

        const order = await tx.customerOrder.findUnique({
          where: { id: input.orderId },
          select: {
            id: true,
            status: true,
            lines: {
              select: {
                quantity: true,
                product: { select: { unitWeightKg: true, requiresColdChain: true } },
              },
            },
          },
        });
        if (!order || order.status !== "READY_FOR_DISPATCH" || order.lines.length === 0 ||
            order.lines.some((line) => !line.product.unitWeightKg || Number(line.product.unitWeightKg) <= 0)) {
          throw new DeliveryJobRejectedError("Order must be READY_FOR_DISPATCH and every product must have a logistics weight");
        }

        const estimatedWeightKg = order.lines.reduce(
          (sum, line) => sum + Number(line.quantity) * Number(line.product.unitWeightKg),
          0,
        );
        if (!Number.isFinite(estimatedWeightKg) || estimatedWeightKg <= 0) {
          throw new DeliveryJobRejectedError("Order logistics weight is invalid");
        }
        const requiresColdChain = order.lines.some((line) => line.product.requiresColdChain);
        const trackingReference = `JFD-${randomBytes(6).toString("hex").toUpperCase()}`;
        const delivery = await tx.delivery.create({
          data: {
            orderId: order.id,
            status: "PENDING",
            trackingReference,
            estimatedWeightKg,
            requiresColdChain,
          },
          select: { id: true },
        });
        await tx.auditEvent.create({
          data: {
            actorId: actor.id,
            action: "DELIVERY_JOB_CREATED",
            entityType: "Delivery",
            entityId: delivery.id,
            metadata: {
              tenantId: input.tenantId,
              orderId: order.id,
              estimatedWeightKg,
              requiresColdChain,
            },
            createdAt: now,
          },
        });
        return {
          deliveryId: delivery.id,
          trackingReference,
          estimatedWeightKg: estimatedWeightKg.toFixed(3),
          requiresColdChain,
          replayed: false,
        };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      // Retry through authorization, never return a replay from an unscoped catch path.
      if ((isDeliveryTransactionConflict(error) || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Delivery job creation retry limit exceeded");
}
