import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertStaffAuthorizationFresh, lockStaffAuthorization, type StaffAuthorization } from "./staff-authorization-transaction";

export class StockQualityRejectedError extends Error {
  constructor(message = "Stock quality release is not authorized or eligible") {
    super(message);
    this.name = "StockQualityRejectedError";
  }
}

export async function releaseQuarantinedStock(
  db: PrismaClient,
  input: {
    lotId: string; authorization: StaffAuthorization; qualityReference: string; inspectionNotes: string;
  },
): Promise<{ lotId: string; releasedQuantityMilli: number; status: "AVAILABLE" }> {
  if (!input.lotId.trim() ||
      !input.qualityReference.trim() || input.qualityReference.length > 160 ||
      !input.inspectionNotes.trim() || input.inspectionNotes.length > 2000) {
    throw new StockQualityRejectedError("Recent MFA and documented quality inspection are required");
  }

  return db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, input.authorization, "STOCK_QUALITY");
    const now = actor.checkedAt;
    await tx.$queryRaw`SELECT l.id FROM "StockLot" l JOIN "Product" p ON p.id = l."productId"
      JOIN "InventoryLocation" loc ON loc.id = l."locationId" WHERE l.id = ${input.lotId}
      FOR UPDATE OF l FOR SHARE OF p, loc`;
    const lot = await tx.stockLot.findUnique({ where: { id: input.lotId },
      select: { id: true, stockOwnerType: true, ownerSupplierId: true, status: true,
        quantityReceived: true, quantityAvailable: true, quantityReserved: true, expiryAt: true, temperatureC: true,
        locationId: true, location: { select: { isActive: true, custodianSupplierId: true, locationType: true } },
        product: { select: { status: true, requiresColdChain: true } } } });
    if (!lot || lot.status !== "QUARANTINE" || !["JATA", "SUPPLIER"].includes(lot.stockOwnerType) ||
        !lot.location.isActive || lot.product.status !== "ACTIVE" ||
        (lot.expiryAt && lot.expiryAt <= now) ||
        (lot.product.requiresColdChain && lot.temperatureC === null) ||
        !lot.quantityAvailable.equals(0) || !lot.quantityReserved.equals(0)) {
      throw new StockQualityRejectedError("Lot is not eligible for quality release");
    }
    let supplierValidUntil: Date | null = null;
    if (lot.stockOwnerType === "SUPPLIER") {
      if (!lot.ownerSupplierId) throw new StockQualityRejectedError("Supplier owner is missing");
      await tx.$queryRaw`SELECT id FROM "Supplier" WHERE id = ${lot.ownerSupplierId} FOR SHARE`;
      const supplier = await tx.supplier.findUnique({ where: { id: lot.ownerSupplierId },
        select: { id: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true } });
      if (!supplier || supplier.status !== "APPROVED" || !supplier.foodSafetyVerified ||
          !supplier.foodSafetyValidUntil || supplier.foodSafetyValidUntil <= now ||
          (lot.location.custodianSupplierId !== supplier.id && lot.location.locationType !== "PARTNER_HUB")) {
        throw new StockQualityRejectedError("Supplier approval, food-safety or custody evidence is invalid");
      }
      supplierValidUntil = supplier.foodSafetyValidUntil;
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
        qualityReleasedAt: now, qualityReleasedByStaffUserId: actor.staffUserId,
        qualityReleaseReference: input.qualityReference.trim() },
    });
    if (updated.count !== 1) throw new StockQualityRejectedError("Lot changed during quality review");
    await tx.auditEvent.create({ data: { actorId: actor.staffUserId, action: "STOCK_QUALITY_RELEASED",
      entityType: "StockLot", entityId: lot.id,
      metadata: { qualityReference: input.qualityReference.trim(),
        inspectionNotes: input.inspectionNotes.trim(), stockOwnerType: lot.stockOwnerType,
        ownerSupplierId: lot.ownerSupplierId ?? "", releasedQuantity: quantity,
        locationId: lot.locationId }, createdAt: now } });
    const finalNow = await assertStaffAuthorizationFresh(tx, actor);
    if ((lot.expiryAt && lot.expiryAt <= finalNow) || (supplierValidUntil && supplierValidUntil <= finalNow)) {
      throw new StockQualityRejectedError("Stock or supplier evidence expired during quality review");
    }
    return { lotId: lot.id, releasedQuantityMilli: Math.round(quantity * 1000), status: "AVAILABLE" as const };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
