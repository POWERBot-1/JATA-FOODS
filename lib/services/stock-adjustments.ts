import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isRecentMfaVerification } from "./staff-sessions";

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
    actorStaffUserId: string; staffSessionId: string; mfaVerifiedAt: Date; now?: Date },
): Promise<{ lotId: string; quantityRemainingMilli: number }> {
  const now = input.now ?? new Date();
  if (!input.lotId.trim() || !Number.isSafeInteger(input.quantityMilli) || input.quantityMilli <= 0 ||
      input.quantityMilli > 1_000_000_000 || !input.reason.trim() || input.reason.length > 500 ||
      !input.evidenceReference.trim() || input.evidenceReference.length > 160 ||
      !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new StockAdjustmentRejectedError("A positive decrease, reason, evidence and recent MFA are required");
  }
  return db.$transaction(async tx => {
    const session = await tx.staffSession.findUnique({ where: { id: input.staffSessionId },
      select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true } });
    if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
        session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
      throw new StockAdjustmentRejectedError("Active MFA-verified staff session required");
    }
    const actor = await tx.staffUser.findUnique({ where: { id: input.actorStaffUserId },
      select: { id: true, status: true, role: true, mfaEnforced: true,
        mfaCredential: { select: { verifiedAt: true, enabledAt: true } } } });
    if (!actor || actor.status !== "ACTIVE" || !["OWNER", "PROCUREMENT"].includes(actor.role) ||
        !actor.mfaEnforced || !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
        input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
        input.mfaVerifiedAt < actor.mfaCredential.enabledAt) {
      throw new StockAdjustmentRejectedError("OWNER or PROCUREMENT with enrolled MFA is required");
    }
    const amount = new Prisma.Decimal((input.quantityMilli / 1000).toFixed(3));
    const lot = await tx.stockLot.findUnique({ where: { id: input.lotId },
      select: { id: true, locationId: true, status: true, quantityAvailable: true, quantityReserved: true,
        stockOwnerType: true } });
    if (!lot || lot.status !== "AVAILABLE" || !["JATA", "SUPPLIER"].includes(lot.stockOwnerType) ||
        lot.quantityAvailable.lessThan(amount)) {
      throw new StockAdjustmentRejectedError("Only classified available stock with sufficient unreserved quantity can be decreased");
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
    await tx.auditEvent.create({ data: { actorId: actor.id, action: "STOCK_QUANTITY_DECREASED",
      entityType: "StockLot", entityId: lot.id,
      metadata: { quantityDecreaseMilli: input.quantityMilli, quantityRemainingMilli: Math.round(remaining * 1000),
        evidenceReference: input.evidenceReference.trim(), reason: input.reason.trim() }, createdAt: now } });
    return { lotId: lot.id, quantityRemainingMilli: Math.round(remaining * 1000) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
