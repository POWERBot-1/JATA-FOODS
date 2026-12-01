import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertStaffAuthorizationFresh, lockStaffAuthorization, type StaffAuthorization } from "./staff-authorization-transaction";
import { assertLotLedger, StockReservationRejectedError } from "./stock-reservations";

export class StockAdjustmentRejectedError extends Error {
  constructor(message = "Stock adjustment is not authorized or eligible") {
    super(message);
    this.name = "StockAdjustmentRejectedError";
  }
}

/** Controlled shrinkage/damage/write-off only. Positive corrections must use receiving. */
export async function recordStockDecrease(
  db: PrismaClient,
  input: { lotId: string; quantityMilli: number; reason: string; evidenceReference: string;
    authorization: StaffAuthorization },
): Promise<{ lotId: string; quantityRemainingMilli: number }> {
  if (!input.lotId.trim() || !Number.isSafeInteger(input.quantityMilli) || input.quantityMilli <= 0 ||
      input.quantityMilli > 1_000_000_000 || !input.reason.trim() || input.reason.length > 500 ||
      !input.evidenceReference.trim() || input.evidenceReference.length > 160) {
    throw new StockAdjustmentRejectedError("A positive decrease, reason, evidence and recent MFA are required");
  }
  return db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, input.authorization, "STOCK_ADJUST");
    const now = actor.checkedAt;
    await tx.$queryRaw`SELECT id FROM "StockLot" WHERE id = ${input.lotId} FOR UPDATE`;
    const amount = new Prisma.Decimal((input.quantityMilli / 1000).toFixed(3));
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
    const refreshed = await tx.stockLot.findUnique({ where: { id: lot.id },
      select: { quantityAvailable: true } });
    const remaining = Number(refreshed?.quantityAvailable.toString() ?? "NaN");
    if (!Number.isFinite(remaining)) throw new StockAdjustmentRejectedError("Unable to verify adjusted balance");
    await tx.stockMovement.create({ data: { lotId: lot.id, locationId: lot.locationId,
      type: "ADJUSTMENT", quantity: amount, reference: input.evidenceReference.trim(),
      reason: input.reason.trim() } });
    await tx.auditEvent.create({ data: { actorId: actor.staffUserId, action: "STOCK_QUANTITY_DECREASED",
      entityType: "StockLot", entityId: lot.id,
      metadata: { quantityDecreaseMilli: input.quantityMilli, quantityRemainingMilli: Math.round(remaining * 1000),
        evidenceReference: input.evidenceReference.trim(), reason: input.reason.trim() }, createdAt: now } });
    await assertStaffAuthorizationFresh(tx, actor);
    return { lotId: lot.id, quantityRemainingMilli: Math.round(remaining * 1000) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
