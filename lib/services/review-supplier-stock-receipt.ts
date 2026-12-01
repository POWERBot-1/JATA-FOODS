import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertStaffAuthorizationFresh, lockStaffAuthorization, type StaffAuthorization } from "./staff-authorization-transaction";
import { assertOfferCapacityLedger, lockOffers } from "./supplier-capacity";
import { isSupplierReceiptCustodyAllowed } from "./supplier-custody";
import { requireVerifiedPayment } from "./payment-evidence";

export class SupplierReceiptReviewRejectedError extends Error {
  constructor(message = "Supplier receipt review is not authorized or eligible") {
    super(message);
    this.name = "SupplierReceiptReviewRejectedError";
  }
}

export async function reviewSupplierStockReceipt(
  db: PrismaClient,
  input: {
    receiptId: string;
    decision: "ACCEPT" | "REJECT";
    reviewReference: string;
    rejectionReason?: string;
    authorization: StaffAuthorization;
  },
): Promise<{ receiptId: string; status: "ACCEPTED" | "REJECTED"; stockLotId: string | null }> {
  if (!input.receiptId.trim() || !input.reviewReference.trim() || input.reviewReference.length > 160 ||
      (input.decision !== "ACCEPT" && input.decision !== "REJECT") ||
      (input.decision === "REJECT" && !input.rejectionReason?.trim())) {
    throw new SupplierReceiptReviewRejectedError("A valid decision, review reference and recent MFA are required");
  }

  return db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, input.authorization, "RECEIPT_REVIEW");
    const now = actor.checkedAt;
    await tx.$queryRaw`SELECT r.id FROM "SupplierStockReceipt" r JOIN "Supplier" s ON s.id = r."supplierId"
      JOIN "Product" p ON p.id = r."productId" JOIN "InventoryLocation" loc ON loc.id = r."locationId"
      WHERE r.id = ${input.receiptId} FOR UPDATE OF r FOR SHARE OF s, p, loc`;

    const receipt = await tx.supplierStockReceipt.findUnique({
      where: { id: input.receiptId },
      select: { id: true, supplierId: true, productId: true, locationId: true,
        lotCode: true, quantityMilli: true, expiryAt: true, temperatureMilliC: true,
        status: true, evidenceRef: true, purchaseOrderLineId: true,
        purchaseOrderLine: { select: { id: true, quantity: true, receivedQuantity: true,
          purchaseOrder: { select: { id: true, supplierId: true, status: true } } } },
        supplier: { select: { id: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true } },
        product: { select: { id: true, status: true, requiresColdChain: true } },
        location: { select: { id: true, isActive: true, locationType: true, custodianSupplierId: true } },
      },
    });
    if (!receipt || receipt.status !== "PENDING_REVIEW") {
      throw new SupplierReceiptReviewRejectedError("Only pending receipts may be reviewed");
    }

    if (input.decision === "REJECT") {
      await tx.supplierStockReceipt.update({
        where: { id: receipt.id },
        data: { status: "REJECTED", reviewedByStaffUserId: actor.staffUserId, reviewedAt: now,
          reviewReference: input.reviewReference },
      });
      await tx.auditEvent.create({
        data: { actorId: actor.staffUserId, action: "SUPPLIER_STOCK_RECEIPT_REJECTED",
          entityType: "SupplierStockReceipt", entityId: receipt.id,
          metadata: { supplierId: receipt.supplierId, reviewReference: input.reviewReference,
            reason: input.rejectionReason!.trim() }, createdAt: now },
      });
      await assertStaffAuthorizationFresh(tx, actor);
      return { receiptId: receipt.id, status: "REJECTED" as const, stockLotId: null };
    }

    if (receipt.supplier.status !== "APPROVED" || !receipt.supplier.foodSafetyVerified ||
        !receipt.supplier.foodSafetyValidUntil || receipt.supplier.foodSafetyValidUntil <= now ||
        receipt.product.status !== "ACTIVE" || !receipt.location.isActive ||
        !isSupplierReceiptCustodyAllowed(receipt.location, receipt.supplierId) ||
        (receipt.product.requiresColdChain && receipt.temperatureMilliC === null) || (receipt.expiryAt && receipt.expiryAt <= now)) {
      throw new SupplierReceiptReviewRejectedError("Supplier, product, custody or cold-chain evidence is not eligible");
    }

    const quantityMilli = Number(receipt.quantityMilli);
    if (!Number.isSafeInteger(quantityMilli) || quantityMilli <= 0) {
      throw new SupplierReceiptReviewRejectedError("Receipt quantity is invalid");
    }
    if (receipt.purchaseOrderLineId) {
      if (!receipt.purchaseOrderLine) throw new SupplierReceiptReviewRejectedError("Purchase order line is missing");
      const poId = receipt.purchaseOrderLine.purchaseOrder.id;
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${poId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "PurchaseOrderLine" WHERE id = ${receipt.purchaseOrderLineId} FOR UPDATE`;
      const line = await tx.purchaseOrderLine.findUnique({ where: { id: receipt.purchaseOrderLineId },
        select: { id: true, productId: true, supplierProductId: true, quantity: true, receivedQuantity: true,
          purchaseOrder: { select: { id: true, supplierId: true, customerOrderId: true, status: true } } } });
      if (!line || line.productId !== receipt.productId || line.purchaseOrder.supplierId !== receipt.supplierId ||
          !line.supplierProductId || !line.purchaseOrder.customerOrderId ||
          !["ACKNOWLEDGED", "PARTIALLY_RECEIVED"].includes(line.purchaseOrder.status)) {
        throw new SupplierReceiptReviewRejectedError("Linked purchase order is no longer eligible for receipt acceptance");
      }
      await tx.$queryRaw`SELECT id FROM "CustomerOrder" WHERE id = ${line.purchaseOrder.customerOrderId} FOR SHARE`;
      await requireVerifiedPayment(tx, line.purchaseOrder.customerOrderId);
      await lockOffers(tx, [line.supplierProductId]);
      await assertOfferCapacityLedger(tx, line.supplierProductId);
      const hold = await tx.supplierCapacityReservation.findUnique({ where: { purchaseOrderId_supplierProductId: {
        purchaseOrderId: line.purchaseOrder.id, supplierProductId: line.supplierProductId } }, select: { status: true } });
      if (!hold || hold.status !== "COMMITTED") throw new SupplierReceiptReviewRejectedError("Committed capacity evidence is missing");
      const accepted = await tx.supplierStockReceipt.aggregate({ where: { purchaseOrderLineId: line.id, status: "ACCEPTED" },
        _sum: { quantityMilli: true } });
      if (!new Prisma.Decimal((accepted._sum.quantityMilli ?? 0n).toString()).div(1000).equals(line.receivedQuantity)) {
        throw new SupplierReceiptReviewRejectedError("Accepted receipt totals do not reconcile");
      }
      const amount = new Prisma.Decimal(quantityMilli).div(1000);
      const lineUpdate = await tx.purchaseOrderLine.updateMany({
        where: { id: line.id, receivedQuantity: { lte: line.quantity.sub(amount) } },
        data: { receivedQuantity: { increment: amount } },
      });
      if (lineUpdate.count !== 1) throw new SupplierReceiptReviewRejectedError("Accepted receipts would exceed the purchase-order line quantity");
    }

    const lot = await tx.stockLot.create({
      data: {
        productId: receipt.productId, locationId: receipt.locationId,
        supplierId: receipt.supplierId, stockOwnerType: "SUPPLIER",
        ownerSupplierId: receipt.supplierId, lotCode: receipt.lotCode,
        quantityReceived: quantityMilli / 1000, quantityAvailable: 0,
        expiryAt: receipt.expiryAt, receivedAt: now, status: "QUARANTINE",
        temperatureC: receipt.temperatureMilliC === null ? null : receipt.temperatureMilliC / 1000,
      },
      select: { id: true },
    });
    await tx.stockMovement.create({
      data: { lotId: lot.id, locationId: receipt.locationId, type: "RECEIPT",
        quantity: quantityMilli / 1000, reference: receipt.id,
        reason: "Supplier receipt accepted into quarantine" },
    });
    await tx.supplierStockReceipt.update({
      where: { id: receipt.id },
      data: { status: "ACCEPTED", reviewedByStaffUserId: actor.staffUserId, reviewedAt: now,
        reviewReference: input.reviewReference },
    });
    if (receipt.purchaseOrderLineId && receipt.purchaseOrderLine) {
      const poId = receipt.purchaseOrderLine.purchaseOrder.id;
      const remaining = await tx.purchaseOrderLine.findMany({
        where: { purchaseOrderId: poId },
        select: { quantity: true, receivedQuantity: true },
      });
      const complete = remaining.length > 0 && remaining.every(line =>
        line.receivedQuantity.greaterThanOrEqualTo(line.quantity));
      await tx.purchaseOrder.updateMany({
        where: { id: poId, status: { in: ["ACKNOWLEDGED", "PARTIALLY_RECEIVED"] } },
        data: { status: complete ? "RECEIVED" : "PARTIALLY_RECEIVED" },
      });
    }
    await tx.auditEvent.create({
      data: { actorId: actor.staffUserId, action: "SUPPLIER_STOCK_RECEIPT_ACCEPTED",
        entityType: "SupplierStockReceipt", entityId: receipt.id,
        metadata: { supplierId: receipt.supplierId, stockLotId: lot.id,
          reviewReference: input.reviewReference, initialLotStatus: "QUARANTINE",
          quantityAvailable: 0, purchaseOrderLineId: receipt.purchaseOrderLineId ?? "" }, createdAt: now },
    });
    const finalNow = await assertStaffAuthorizationFresh(tx, actor);
    if ((receipt.expiryAt && receipt.expiryAt <= finalNow) ||
        (receipt.supplier.foodSafetyValidUntil && receipt.supplier.foodSafetyValidUntil <= finalNow)) {
      throw new SupplierReceiptReviewRejectedError("Receipt or supplier evidence expired during review");
    }
    return { receiptId: receipt.id, status: "ACCEPTED" as const, stockLotId: lot.id };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
