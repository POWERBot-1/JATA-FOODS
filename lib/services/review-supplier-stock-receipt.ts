import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isRecentMfaVerification } from "./staff-sessions";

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
    actorStaffUserId: string;
    staffSessionId: string;
    mfaVerifiedAt: Date;
    now?: Date;
  },
): Promise<{ receiptId: string; status: "ACCEPTED" | "REJECTED"; stockLotId: string | null }> {
  const now = input.now ?? new Date();
  if (!input.receiptId.trim() || !input.reviewReference.trim() || input.reviewReference.length > 160 ||
      !input.actorStaffUserId.trim() || !input.staffSessionId.trim() ||
      (input.decision !== "ACCEPT" && input.decision !== "REJECT") ||
      (input.decision === "REJECT" && !input.rejectionReason?.trim()) ||
      !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new SupplierReceiptReviewRejectedError("A valid decision, review reference and recent MFA are required");
  }

  return db.$transaction(async tx => {
    const session = await tx.staffSession.findUnique({
      where: { id: input.staffSessionId },
      select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true },
    });
    if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
        session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
      throw new SupplierReceiptReviewRejectedError("An active MFA-verified staff session is required");
    }
    const actor = await tx.staffUser.findUnique({
      where: { id: input.actorStaffUserId },
      select: { id: true, status: true, role: true, mfaEnforced: true,
        mfaCredential: { select: { verifiedAt: true, enabledAt: true } } },
    });
    if (!actor || actor.status !== "ACTIVE" || !["OWNER", "PROCUREMENT"].includes(actor.role) ||
        !actor.mfaEnforced || !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
        input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
        input.mfaVerifiedAt < actor.mfaCredential.enabledAt) {
      throw new SupplierReceiptReviewRejectedError("OWNER or PROCUREMENT with enrolled MFA is required");
    }

    const receipt = await tx.supplierStockReceipt.findUnique({
      where: { id: input.receiptId },
      select: { id: true, supplierId: true, productId: true, locationId: true,
        lotCode: true, quantityMilli: true, expiryAt: true, temperatureMilliC: true,
        status: true, evidenceRef: true,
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
        data: { status: "REJECTED", reviewedByStaffUserId: actor.id, reviewedAt: now,
          reviewReference: input.reviewReference },
      });
      await tx.auditEvent.create({
        data: { actorId: actor.id, action: "SUPPLIER_STOCK_RECEIPT_REJECTED",
          entityType: "SupplierStockReceipt", entityId: receipt.id,
          metadata: { supplierId: receipt.supplierId, reviewReference: input.reviewReference,
            reason: input.rejectionReason!.trim() }, createdAt: now },
      });
      return { receiptId: receipt.id, status: "REJECTED" as const, stockLotId: null };
    }

    if (receipt.supplier.status !== "APPROVED" || !receipt.supplier.foodSafetyVerified ||
        !receipt.supplier.foodSafetyValidUntil || receipt.supplier.foodSafetyValidUntil <= now ||
        receipt.product.status !== "ACTIVE" || !receipt.location.isActive ||
        (receipt.location.custodianSupplierId !== receipt.supplierId &&
          receipt.location.locationType !== "PARTNER_HUB") ||
        (receipt.product.requiresColdChain && receipt.temperatureMilliC === null)) {
      throw new SupplierReceiptReviewRejectedError("Supplier, product, custody or cold-chain evidence is not eligible");
    }

    const quantityMilli = Number(receipt.quantityMilli);
    if (!Number.isSafeInteger(quantityMilli) || quantityMilli <= 0) {
      throw new SupplierReceiptReviewRejectedError("Receipt quantity is invalid");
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
      data: { status: "ACCEPTED", reviewedByStaffUserId: actor.id, reviewedAt: now,
        reviewReference: input.reviewReference },
    });
    await tx.auditEvent.create({
      data: { actorId: actor.id, action: "SUPPLIER_STOCK_RECEIPT_ACCEPTED",
        entityType: "SupplierStockReceipt", entityId: receipt.id,
        metadata: { supplierId: receipt.supplierId, stockLotId: lot.id,
          reviewReference: input.reviewReference, initialLotStatus: "QUARANTINE",
          quantityAvailable: 0 }, createdAt: now },
    });
    return { receiptId: receipt.id, status: "ACCEPTED" as const, stockLotId: lot.id };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
