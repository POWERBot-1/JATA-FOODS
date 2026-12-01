import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertStaffAuthorizationFresh, lockStaffAuthorization, type StaffAuthorization } from "./staff-authorization-transaction";
import { isSupplierReceiptCustodyAllowed } from "./supplier-custody";
import { requireVerifiedPayment } from "./payment-evidence";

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
      select: { id: true, productId: true, supplierId: true, lotCode: true, stockOwnerType: true, ownerSupplierId: true, status: true,
        quantityReceived: true, quantityAvailable: true, quantityReserved: true, expiryAt: true, temperatureC: true,
        qualityReleasedAt: true, qualityReleasedByStaffUserId: true, qualityReleaseReference: true,
        locationId: true, location: { select: { isActive: true, custodianSupplierId: true, locationType: true } },
        product: { select: { status: true, requiresColdChain: true } } } });
    if (!lot || lot.status !== "QUARANTINE" || !["JATA", "SUPPLIER"].includes(lot.stockOwnerType) ||
        !lot.location.isActive || lot.product.status !== "ACTIVE" ||
        (lot.expiryAt && lot.expiryAt <= now) ||
        (lot.product.requiresColdChain && lot.temperatureC === null) ||
        !lot.quantityAvailable.equals(0) || !lot.quantityReserved.equals(0) ||
        lot.qualityReleasedAt !== null || lot.qualityReleasedByStaffUserId !== null || lot.qualityReleaseReference !== null) {
      throw new StockQualityRejectedError("Lot is not eligible for quality release");
    }
    // This operation releases a newly received lot, not a previously sold,
    // reserved, adjusted or re-quarantined balance. Never recreate the original
    // received quantity when history is missing or contains later movements.
    const [movements, priorReservation, priorRelease] = await Promise.all([
      tx.stockMovement.findMany({ where: { lotId: lot.id }, select: { type: true, quantity: true,
        locationId: true, reference: true }, take: 2 }),
      tx.stockReservation.findFirst({ where: { lotId: lot.id }, select: { id: true } }),
      tx.auditEvent.findFirst({ where: { entityType: "StockLot", entityId: lot.id, action: "STOCK_QUALITY_RELEASED" }, select: { id: true } }),
    ]);
    const receiptReference = movements[0]?.reference?.trim();
    if (priorReservation || priorRelease || movements.length !== 1 || movements[0].type !== "RECEIPT" ||
        movements[0].locationId !== lot.locationId || !movements[0].quantity.equals(lot.quantityReceived) || !receiptReference) {
      throw new StockQualityRejectedError("Lot receipt history is missing or already used");
    }
    let supplierValidUntil: Date | null = null;
    if (lot.stockOwnerType === "SUPPLIER") {
      if (!lot.ownerSupplierId || lot.ownerSupplierId !== lot.supplierId) throw new StockQualityRejectedError("Supplier owner or source is inconsistent");
      await tx.$queryRaw`SELECT id FROM "Supplier" WHERE id = ${lot.ownerSupplierId} FOR SHARE`;
      await tx.$queryRaw`SELECT id FROM "SupplierStockReceipt" WHERE id = ${receiptReference} FOR SHARE`;
      const receipt = await tx.supplierStockReceipt.findUnique({ where: { id: receiptReference },
        select: { status: true, supplierId: true, productId: true, locationId: true, lotCode: true, quantityMilli: true,
          purchaseOrderLineId: true, expiryAt: true, temperatureMilliC: true, reviewedAt: true, reviewedByStaffUserId: true, reviewReference: true } });
      if (!receipt || receipt.status !== "ACCEPTED" || receipt.supplierId !== lot.supplierId ||
          receipt.productId !== lot.productId || receipt.locationId !== lot.locationId || receipt.lotCode !== lot.lotCode ||
          !receipt.reviewedAt || receipt.reviewedAt > now || !receipt.reviewedByStaffUserId?.trim() || !receipt.reviewReference?.trim() ||
          (receipt.expiryAt?.getTime() ?? null) !== (lot.expiryAt?.getTime() ?? null) ||
          (receipt.temperatureMilliC === null ? lot.temperatureC !== null :
            !lot.temperatureC || !lot.temperatureC.mul(1000).equals(receipt.temperatureMilliC)) ||
          !new Prisma.Decimal(receipt.quantityMilli.toString()).div(1000).equals(lot.quantityReceived)) {
        throw new StockQualityRejectedError("Accepted supplier receipt does not match the quarantined lot");
      }
      await tx.$queryRaw`SELECT id FROM "AuditEvent" WHERE "entityType" = 'SupplierStockReceipt'
        AND "entityId" = ${receiptReference} AND action = 'SUPPLIER_STOCK_RECEIPT_ACCEPTED' FOR SHARE`;
      const receiptAudits = await tx.auditEvent.findMany({ where: { entityType: "SupplierStockReceipt", entityId: receiptReference,
        action: "SUPPLIER_STOCK_RECEIPT_ACCEPTED" }, select: { actorId: true, metadata: true }, take: 2 });
      const receiptAudit = receiptAudits[0], metadata = receiptAudit?.metadata;
      if (receiptAudits.length !== 1 || receiptAudit.actorId !== receipt.reviewedByStaffUserId ||
          !metadata || typeof metadata !== "object" || Array.isArray(metadata) || metadata.stockLotId !== lot.id) {
        throw new StockQualityRejectedError("Accepted supplier receipt audit does not match the quarantined lot");
      }
      if (receipt.purchaseOrderLineId) {
        await tx.$queryRaw`SELECT l.id FROM "PurchaseOrderLine" l JOIN "PurchaseOrder" po ON po.id = l."purchaseOrderId"
          WHERE l.id = ${receipt.purchaseOrderLineId} FOR SHARE OF l, po`;
        const line = await tx.purchaseOrderLine.findUnique({ where: { id: receipt.purchaseOrderLineId },
          select: { productId: true, purchaseOrder: { select: { supplierId: true, customerOrderId: true, status: true } } } });
        if (!line || line.productId !== lot.productId || line.purchaseOrder.supplierId !== lot.supplierId ||
            !line.purchaseOrder.customerOrderId || !["ACKNOWLEDGED", "PARTIALLY_RECEIVED", "RECEIVED"].includes(line.purchaseOrder.status)) {
          throw new StockQualityRejectedError("Supplier receipt purchase order is inconsistent");
        }
        await tx.$queryRaw`SELECT id FROM "CustomerOrder" WHERE id = ${line.purchaseOrder.customerOrderId} FOR SHARE`;
        await requireVerifiedPayment(tx, line.purchaseOrder.customerOrderId);
      }
      const supplier = await tx.supplier.findUnique({ where: { id: lot.ownerSupplierId },
        select: { id: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true } });
      if (!supplier || supplier.status !== "APPROVED" || !supplier.foodSafetyVerified ||
          !supplier.foodSafetyValidUntil || supplier.foodSafetyValidUntil <= now ||
          !isSupplierReceiptCustodyAllowed(lot.location, supplier.id)) {
        throw new StockQualityRejectedError("Supplier approval, food-safety or custody evidence is invalid");
      }
      supplierValidUntil = supplier.foodSafetyValidUntil;
    } else {
      if (lot.ownerSupplierId !== null || lot.location.custodianSupplierId !== null) {
        throw new StockQualityRejectedError("JATA-owned stock must have no supplier owner and be in JATA-controlled custody");
      }
      // A supplier receipt does not prove transfer of legal ownership. In
      // particular, a legacy/relabelled JATA lot must not bypass the payment
      // gate by changing its owner type. Unrelated JATA receipt references are
      // unaffected; any reference resolving to a supplier receipt fails closed.
      await tx.$queryRaw`SELECT id FROM "SupplierStockReceipt" WHERE id = ${receiptReference} FOR SHARE`;
      const supplierReceipt = await tx.supplierStockReceipt.findUnique({ where: { id: receiptReference }, select: { id: true } });
      if (supplierReceipt) throw new StockQualityRejectedError("Supplier receipt does not verify transfer to JATA ownership");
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
