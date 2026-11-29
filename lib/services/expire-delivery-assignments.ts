import { isIsolatedDeliveryTest } from "./delivery-test-containment";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isDeliveryTransactionConflict } from "./delivery-transaction-conflict";

/** Shared atomic expiry transition. Call only inside a serializable transaction. */
export async function expireDeliveryAssignment(tx: Prisma.TransactionClient, assignmentId: string, now: Date): Promise<boolean> {
  if (!isIsolatedDeliveryTest()) throw new Error("Delivery expiry is unavailable");
  const assignment = await tx.deliveryAssignment.findUnique({ where: { id: assignmentId }, select: {
    id: true, status: true, expiresAt: true, responseTokenExpiresAt: true, deliveryId: true, driverId: true,
    delivery: { select: { status: true, driverReference: true } },
  } });
  if (!assignment || assignment.status !== "OFFERED" ||
      (assignment.expiresAt > now && (!assignment.responseTokenExpiresAt || assignment.responseTokenExpiresAt > now))) return false;
  await tx.deliveryAssignment.update({ where: { id: assignment.id }, data: {
    status: "EXPIRED", respondedAt: now, responseTokenHash: null, responseTokenExpiresAt: null,
  } });
  const replacement = await tx.deliveryAssignment.findFirst({ where: {
    deliveryId: assignment.deliveryId, id: { not: assignment.id },
    OR: [{ status: "ACCEPTED" }, { status: "OFFERED", expiresAt: { gt: now } }],
  }, select: { id: true } });
  const release = !replacement && assignment.delivery.status === "ASSIGNED" && assignment.delivery.driverReference === assignment.driverId;
  if (release) await tx.delivery.update({ where: { id: assignment.deliveryId }, data: { status: "PENDING", driverReference: null } });
  await tx.deliveryTrackingEvent.create({ data: {
    deliveryId: assignment.deliveryId, assignmentId: assignment.id, driverId: assignment.driverId,
    status: release ? "PENDING" : assignment.delivery.status, noteCode: "DRIVER_OFFER_EXPIRED", occurredAt: now, recordedAt: now,
  } });
  await tx.auditEvent.create({ data: {
    action: "DELIVERY_ASSIGNMENT_EXPIRED", entityType: "DeliveryAssignment", entityId: assignment.id,
    metadata: { deliveryId: assignment.deliveryId, driverId: assignment.driverId }, createdAt: now,
  } });
  return true;
}

/** Bounded, retryable batch for a separately scheduled worker; no outbound dispatch. */
export async function sweepExpiredDeliveryAssignments(db: PrismaClient, input: { limit: number; now?: Date }) {
  if (!isIsolatedDeliveryTest()) throw new Error("Delivery expiry is unavailable");
  const now = input.now ?? new Date();
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 50 || !Number.isFinite(now.getTime())) throw new RangeError("Invalid expiry sweep parameters");
  const candidates = await db.deliveryAssignment.findMany({ where: { status: "OFFERED", OR: [
    { expiresAt: { lte: now } }, { responseTokenExpiresAt: { lte: now } },
  ] }, select: { id: true }, orderBy: [{ expiresAt: "asc" }, { id: "asc" }], take: input.limit });
  let expired = 0;
  for (const candidate of candidates) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const changed = await db.$transaction((tx) => expireDeliveryAssignment(tx, candidate.id, now), {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
        if (changed) expired++;
        break;
      } catch (error) {
        if (isDeliveryTransactionConflict(error) && attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
          continue;
        }
        throw error;
      }
    }
  }
  // Hashes are only retry proofs. Prune expired proofs in a separate bounded batch.
  const terminal = await db.deliveryAssignment.findMany({ where: {
    status: { not: "OFFERED" }, responseTokenHash: { not: null }, responseTokenExpiresAt: { lte: now },
  }, select: { id: true }, orderBy: [{ responseTokenExpiresAt: "asc" }, { id: "asc" }], take: input.limit });
  const pruned = await db.deliveryAssignment.updateMany({ where: {
    id: { in: terminal.map((row) => row.id) }, status: { not: "OFFERED" }, responseTokenExpiresAt: { lte: now },
  }, data: { responseTokenHash: null, responseTokenExpiresAt: null } });
  return { scanned: candidates.length, expired, pruned: pruned.count };
}
