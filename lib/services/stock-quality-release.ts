import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isRecentMfaVerification } from "./staff-sessions";

export class StockQualityRejectedError extends Error {
  constructor(message = "Stock quality release is not authorized or eligible") {
    super(message);
    this.name = "StockQualityRejectedError";
  }
}

export async function releaseQuarantinedStock(
  db: PrismaClient,
  input: {
    lotId: string; actorStaffUserId: string; staffSessionId: string;
    mfaVerifiedAt: Date; qualityReference: string; inspectionNotes: string;
    now?: Date;
  },
): Promise<{ lotId: string; releasedQuantityMilli: number; status: "AVAILABLE" }> {
  const now = input.now ?? new Date();
  if (!input.lotId.trim() || !input.actorStaffUserId.trim() || !input.staffSessionId.trim() ||
      !input.qualityReference.trim() || input.qualityReference.length > 160 ||
      !input.inspectionNotes.trim() || input.inspectionNotes.length > 2000 ||
      !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new StockQualityRejectedError("Recent MFA and documented quality inspection are required");
  }

  return db.$transaction(async tx => {
    const session = await tx.staffSession.findUnique({ where: { id: input.staffSessionId },
      select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true } });
    if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
        session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
      throw new StockQualityRejectedError("Active MFA-verified staff session required");
    }
    const actor = await tx.staffUser.findUnique({ where: { id: input.actorStaffUserId },
      select: { id: true, status: true, role: true, mfaEnforced: true,
        mfaCredential: { select: { verifiedAt: true, enabledAt: true } } } });
    if (!actor || actor.status !== "ACTIVE" || !["OWNER", "PROCUREMENT"].includes(actor.role) ||
        !actor.mfaEnforced || !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
        input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
        input.mfaVerifiedAt < actor.mfaCredential.enabledAt) {
      throw new StockQualityRejectedError("OWNER or PROCUREMENT with enrolled MFA is required");
    }
    const lot = await tx.stockLot.findUnique({ where: { id: input.lotId },
      select: { id: true, stockOwnerType: true, ownerSupplierId: true, status: true,
        quantityReceived: true, quantityReserved: true, expiryAt: true, temperatureC: true,
        locationId: true, location: { select: { isActive: true, custodianSupplierId: true, locationType: true } },
        product: { select: { status: true, requiresColdChain: true } } } });
    if (!lot || lot.status !== "QUARANTINE" || !["JATA", "SUPPLIER"].includes(lot.stockOwnerType) ||
        !lot.location.isActive || lot.product.status !== "ACTIVE" ||
        (lot.expiryAt && lot.expiryAt <= now) ||
        (lot.product.requiresColdChain && lot.temperatureC === null) ||
        lot.quantityReserved.greaterThan(0)) {
      throw new StockQualityRejectedError("Lot is not eligible for quality release");
    }
    if (lot.stockOwnerType === "SUPPLIER") {
      if (!lot.ownerSupplierId) throw new StockQualityRejectedError("Supplier owner is missing");
      const supplier = await tx.supplier.findUnique({ where: { id: lot.ownerSupplierId },
        select: { id: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true } });
      if (!supplier || supplier.status !== "APPROVED" || !supplier.foodSafetyVerified ||
          !supplier.foodSafetyValidUntil || supplier.foodSafetyValidUntil <= now ||
          (lot.location.custodianSupplierId !== supplier.id && lot.location.locationType !== "PARTNER_HUB")) {
        throw new StockQualityRejectedError("Supplier approval, food-safety or custody evidence is invalid");
      }
    } else if (lot.location.custodianSupplierId !== null) {
      throw new StockQualityRejectedError("JATA-owned stock must be in JATA-controlled custody");
    }
    const quantity = Number(lot.quantityReceived.toString());
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isSafeInteger(Math.round(quantity * 1000))) {
      throw new StockQualityRejectedError("Received quantity is invalid");
    }
    const updated = await tx.stockLot.updateMany({
      where: { id: lot.id, status: "QUARANTINE", quantityReserved: 0 },
      data: { status: "AVAILABLE", quantityAvailable: new Prisma.Decimal(quantity.toFixed(3)),
        qualityReleasedAt: now, qualityReleasedByStaffUserId: actor.id,
        qualityReleaseReference: input.qualityReference.trim() },
    });
    if (updated.count !== 1) throw new StockQualityRejectedError("Lot changed during quality review");
    await tx.auditEvent.create({ data: { actorId: actor.id, action: "STOCK_QUALITY_RELEASED",
      entityType: "StockLot", entityId: lot.id,
      metadata: { qualityReference: input.qualityReference.trim(),
        inspectionNotes: input.inspectionNotes.trim(), stockOwnerType: lot.stockOwnerType,
        ownerSupplierId: lot.ownerSupplierId ?? "", releasedQuantity: quantity,
        locationId: lot.locationId }, createdAt: now } });
    return { lotId: lot.id, releasedQuantityMilli: Math.round(quantity * 1000), status: "AVAILABLE" as const };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
