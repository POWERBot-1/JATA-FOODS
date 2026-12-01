import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertStaffAuthorizationFresh, lockStaffAuthorization, type StaffAuthorization } from "./staff-authorization-transaction";
import { assertLotLedger, StockReservationRejectedError } from "./stock-reservations";

export class StockAdjustmentRejectedError extends Error {
  constructor(message = "Stock adjustment is not authorized or eligible") {
    super(message);
    this.name = "StockAdjustmentRejectedError";
  }
}

const DECREASE_SCOPE = "stock.decrease.v1";
type DecreaseResult = { lotId: string; quantityRemainingMilli: number; replayed: boolean };

/**
 * Controlled shrinkage/damage/write-off only. Positive corrections must use
 * receiving. The caller must persist and reuse a unique key for each intended
 * decrease. quantityRemainingMilli is the balance immediately after that
 * decrease, not a current balance; replayed indicates a historical response.
 */
export async function recordStockDecrease(
  db: PrismaClient,
  input: { lotId: string; quantityMilli: number; reason: string; evidenceReference: string;
    idempotencyKey: string; authorization: StaffAuthorization },
): Promise<DecreaseResult> {
  if (!input || typeof input.lotId !== "string" || !input.lotId.trim() ||
      !Number.isSafeInteger(input.quantityMilli) || input.quantityMilli <= 0 || input.quantityMilli > 1_000_000_000 ||
      typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 500 ||
      typeof input.evidenceReference !== "string" || !input.evidenceReference.trim() || input.evidenceReference.length > 160 ||
      typeof input.idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(input.idempotencyKey)) {
    throw new StockAdjustmentRejectedError("A positive decrease, reason, evidence, idempotency key and recent MFA are required");
  }
  const reason = input.reason.trim(), evidenceReference = input.evidenceReference.trim();
  const amount = new Prisma.Decimal(input.quantityMilli).div(1000);
  return db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, input.authorization, "STOCK_ADJUST");
    const now = actor.checkedAt;
    // Bind retries to the authenticated staff user, not a bearer or session, so
    // a newly authenticated session for that same user can safely retry.
    const requestHash = createHash("sha256").update(JSON.stringify([
      actor.staffUserId, input.lotId, input.quantityMilli, reason, evidenceReference,
    ])).digest("hex");
    const previous = await tx.idempotencyRecord.findUnique({ where: { scope_key: { scope: DECREASE_SCOPE, key: input.idempotencyKey } },
      select: { id: true, requestHash: true, response: true, expiresAt: true } });
    if (previous) {
      const response = previous.response;
      if (previous.requestHash !== requestHash || previous.expiresAt !== null || !response ||
          typeof response !== "object" || Array.isArray(response) || response.lotId !== input.lotId ||
          typeof response.movementId !== "string" || !response.movementId ||
          typeof response.auditId !== "string" || !response.auditId ||
          typeof response.quantityRemainingMilli !== "number" || !Number.isSafeInteger(response.quantityRemainingMilli) ||
          response.quantityRemainingMilli < 0) {
        throw new StockAdjustmentRejectedError("Idempotency key conflicts with an existing stock decrease");
      }
      const [movement, audit] = await Promise.all([
        tx.stockMovement.findUnique({ where: { id: response.movementId },
          select: { id: true, lotId: true, locationId: true, type: true, quantity: true, reference: true, reason: true } }),
        tx.auditEvent.findUnique({ where: { id: response.auditId },
          select: { actorId: true, action: true, entityType: true, entityId: true, metadata: true } }),
      ]);
      const metadata = audit?.metadata;
      if (!movement || movement.lotId !== input.lotId || movement.type !== "ADJUSTMENT" ||
          !movement.quantity.equals(amount) || movement.reference !== evidenceReference || movement.reason !== reason ||
          !audit || audit.actorId !== actor.staffUserId || audit.action !== "STOCK_QUANTITY_DECREASED" ||
          audit.entityType !== "StockLot" || audit.entityId !== input.lotId ||
          !metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
          metadata.idempotencyRecordId !== previous.id || metadata.movementId !== movement.id ||
          metadata.locationId !== movement.locationId || metadata.quantityDecreaseMilli !== input.quantityMilli ||
          metadata.quantityRemainingMilli !== response.quantityRemainingMilli ||
          metadata.evidenceReference !== evidenceReference || metadata.reason !== reason) {
        throw new StockAdjustmentRejectedError("Stored stock decrease evidence does not reconcile");
      }
      await assertStaffAuthorizationFresh(tx, actor);
      return { lotId: input.lotId, quantityRemainingMilli: response.quantityRemainingMilli, replayed: true };
    }

    // Claim before locking the lot: the existing unique (scope,key) constraint
    // also prevents the same key being used concurrently against different lots.
    // A database conflict is a safe failure; retry with the same key.
    const claim = await tx.idempotencyRecord.create({ data: { scope: DECREASE_SCOPE, key: input.idempotencyKey, requestHash },
      select: { id: true } });
    await tx.$queryRaw`SELECT id FROM "StockLot" WHERE id = ${input.lotId} FOR UPDATE`;
    const lot = await tx.stockLot.findUnique({ where: { id: input.lotId },
      select: { id: true, productId: true, locationId: true, status: true, quantityReceived: true,
        quantityAvailable: true, quantityReserved: true, stockOwnerType: true } });
    if (!lot || lot.status !== "AVAILABLE" || !["JATA", "SUPPLIER"].includes(lot.stockOwnerType) ||
        lot.quantityAvailable.lessThan(amount)) {
      throw new StockAdjustmentRejectedError("Only classified available stock with sufficient unreserved quantity can be decreased");
    }
    try {
      await assertLotLedger(tx, lot);
    } catch (error) {
      if (!(error instanceof StockReservationRejectedError)) throw error;
      throw new StockAdjustmentRejectedError("Stock reservation ledger does not reconcile");
    }
    if (lot.stockOwnerType === "SUPPLIER" && !lot.quantityReserved.equals(0)) {
      throw new StockAdjustmentRejectedError("Supplier-owned stock cannot carry buyer reservations");
    }
    const changed = await tx.stockLot.updateMany({
      where: { id: lot.id, status: "AVAILABLE", quantityAvailable: { gte: amount } },
      data: { quantityAvailable: { decrement: amount } },
    });
    if (changed.count !== 1) throw new StockAdjustmentRejectedError("Stock changed during adjustment");
    const refreshed = await tx.stockLot.findUnique({ where: { id: lot.id }, select: { quantityAvailable: true } });
    const quantityRemainingMilli = Number(refreshed?.quantityAvailable.mul(1000).toString() ?? "NaN");
    if (!Number.isSafeInteger(quantityRemainingMilli) || quantityRemainingMilli < 0) {
      throw new StockAdjustmentRejectedError("Unable to verify adjusted balance");
    }
    const movement = await tx.stockMovement.create({ data: { lotId: lot.id, locationId: lot.locationId,
      type: "ADJUSTMENT", quantity: amount, reference: evidenceReference, reason }, select: { id: true } });
    const audit = await tx.auditEvent.create({ data: { actorId: actor.staffUserId, action: "STOCK_QUANTITY_DECREASED",
      entityType: "StockLot", entityId: lot.id,
      metadata: { quantityDecreaseMilli: input.quantityMilli, quantityRemainingMilli, evidenceReference, reason,
        locationId: lot.locationId, movementId: movement.id, idempotencyRecordId: claim.id }, createdAt: now }, select: { id: true } });
    await tx.idempotencyRecord.update({ where: { id: claim.id }, data: { response: {
      lotId: lot.id, quantityRemainingMilli, movementId: movement.id, auditId: audit.id,
    } } });
    await assertStaffAuthorizationFresh(tx, actor);
    return { lotId: lot.id, quantityRemainingMilli, replayed: false };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
