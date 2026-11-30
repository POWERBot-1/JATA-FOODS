import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { hasSupplierCapability, type SupplierMembershipCapability } from "./supplier-memberships";

export class SupplierCommerceRejectedError extends Error {
  constructor(message = "Supplier commerce operation is not authorized or eligible") {
    super(message);
    this.name = "SupplierCommerceRejectedError";
  }
}

async function requireSupplierAccess(
  tx: Prisma.TransactionClient,
  input: { supplierId: string; principalId: string; capability: SupplierMembershipCapability },
  now: Date,
) {
  const membership = await tx.supplierMembership.findFirst({
    where: {
      supplierId: input.supplierId, principalId: input.principalId, status: "ACTIVE",
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      supplier: { status: "APPROVED" },
      principal: { kind: "SUPPLIER", status: "ACTIVE" },
    },
    select: { id: true, capabilities: true },
  });
  if (!membership || !hasSupplierCapability({ capabilities: membership.capabilities }, input.capability)) {
    throw new SupplierCommerceRejectedError();
  }
  return membership;
}

export interface SupplierOfferUpdateInput {
  supplierId: string;
  principalId: string;
  productId: string;
  supplierSku?: string;
  unitCostMinor: number;
  minimumOrderQtyMilli: number;
  leadTimeHours: number;
  available: boolean;
  availableQuantityMilli: number;
  capacityQuantityMilli?: number;
  coldChainCapable: boolean;
  priceValidUntil: Date;
  now?: Date;
}

/** Supplier-scoped offer maintenance. No caller-provided staff or buyer authority. */
export async function updateOwnSupplierOffer(
  db: PrismaClient,
  input: SupplierOfferUpdateInput,
): Promise<{ offerId: string; created: boolean }> {
  const now = input.now ?? new Date();
  const capacity = input.capacityQuantityMilli ?? input.availableQuantityMilli;
  if (!input.supplierId.trim() || !input.principalId.trim() || !input.productId.trim() ||
      !Number.isFinite(now.getTime()) || !Number.isSafeInteger(input.unitCostMinor) ||
      input.unitCostMinor <= 0 || input.unitCostMinor > 100_000_000 ||
      !Number.isSafeInteger(input.minimumOrderQtyMilli) || input.minimumOrderQtyMilli <= 0 ||
      input.minimumOrderQtyMilli > 1_000_000_000 ||
      !Number.isInteger(input.leadTimeHours) || input.leadTimeHours < 0 || input.leadTimeHours > 720 ||
      !Number.isSafeInteger(input.availableQuantityMilli) || input.availableQuantityMilli < 0 ||
      input.availableQuantityMilli > 1_000_000_000 ||
      !Number.isSafeInteger(capacity) || capacity < input.availableQuantityMilli || capacity > 1_000_000_000 ||
      !(input.priceValidUntil instanceof Date) || !Number.isFinite(input.priceValidUntil.getTime()) ||
      input.priceValidUntil <= now || input.priceValidUntil.getTime() > now.getTime() + 90 * 86400000 ||
      (input.available && input.availableQuantityMilli <= 0) ||
      (input.supplierSku !== undefined && (!input.supplierSku.trim() || input.supplierSku.length > 64))) {
    throw new SupplierCommerceRejectedError("Offer values are invalid or outside allowed bounds");
  }

  return db.$transaction(async tx => {
    await requireSupplierAccess(tx, {
      supplierId: input.supplierId, principalId: input.principalId, capability: "OFFER_WRITE",
    }, now);
    const supplier = await tx.supplier.findUnique({
      where: { id: input.supplierId },
      select: { id: true, foodSafetyVerified: true, foodSafetyValidUntil: true },
    });
    if (!supplier?.foodSafetyVerified || !supplier.foodSafetyValidUntil || supplier.foodSafetyValidUntil <= now) {
      throw new SupplierCommerceRejectedError("Current food-safety verification is required to publish offers");
    }
    const product = await tx.product.findUnique({
      where: { id: input.productId }, select: { id: true, status: true, requiresColdChain: true },
    });
    if (!product || product.status !== "ACTIVE" ||
        (product.requiresColdChain && input.available && !input.coldChainCapable)) {
      throw new SupplierCommerceRejectedError("Product is inactive or cold-chain capability is insufficient");
    }
    const existing = await tx.supplierProduct.findUnique({
      where: { supplierId_productId: { supplierId: supplier.id, productId: product.id } },
      select: { id: true },
    });
    const data = {
      supplierSku: input.supplierSku?.trim() || null, unitCost: input.unitCostMinor / 100,
      currency: "KES", minimumOrderQty: input.minimumOrderQtyMilli / 1000,
      leadTimeHours: input.leadTimeHours, available: input.available,
      availableQuantity: input.availableQuantityMilli / 1000,
      capacityQuantity: capacity / 1000, coldChainCapable: input.coldChainCapable,
      lastAvailabilityConfirmedAt: now, priceValidUntil: input.priceValidUntil,
    };
    const offer = existing
      ? await tx.supplierProduct.update({ where: { id: existing.id }, data, select: { id: true } })
      : await tx.supplierProduct.create({
          data: { supplierId: supplier.id, productId: product.id, ...data }, select: { id: true },
        });
    await tx.supplierAuditEvent.create({
      data: { supplierId: supplier.id, principalId: input.principalId,
        action: existing ? "SUPPLIER_OFFER_UPDATED" : "SUPPLIER_OFFER_CREATED",
        entityType: "SupplierProduct", entityId: offer.id,
        metadata: { productId: product.id, unitCostMinor: input.unitCostMinor,
          minimumOrderQtyMilli: input.minimumOrderQtyMilli, available: input.available,
          availableQuantityMilli: input.availableQuantityMilli, capacityQuantityMilli: capacity,
          coldChainCapable: input.coldChainCapable, priceValidUntil: input.priceValidUntil.toISOString() },
        createdAt: now },
    });
    return { offerId: offer.id, created: !existing };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export interface SubmitSupplierStockReceiptInput {
  supplierId: string;
  principalId: string;
  productId: string;
  locationId: string;
  lotCode: string;
  quantityMilli: number;
  expiryAt?: Date;
  temperatureMilliC?: number;
  evidenceRef?: string;
  purchaseOrderLineId?: string;
  now?: Date;
}

/**
 * Supplier stock receipt is a declaration awaiting independent staff inspection.
 * It deliberately does not create StockLot or alter sellable inventory.
 */
export async function submitSupplierStockReceipt(
  db: PrismaClient,
  input: SubmitSupplierStockReceiptInput,
): Promise<{ receiptId: string; status: "PENDING_REVIEW" }> {
  const now = input.now ?? new Date();
  if (!input.supplierId.trim() || !input.principalId.trim() || !input.productId.trim() ||
      !input.locationId.trim() || !input.lotCode.trim() || input.lotCode.length > 96 ||
      !Number.isSafeInteger(input.quantityMilli) || input.quantityMilli <= 0 ||
      input.quantityMilli > 1_000_000_000 ||
      (input.expiryAt !== undefined && (!Number.isFinite(input.expiryAt.getTime()) || input.expiryAt <= now)) ||
      (input.temperatureMilliC !== undefined && (!Number.isInteger(input.temperatureMilliC) ||
        input.temperatureMilliC < -100_000 || input.temperatureMilliC > 150_000)) ||
      (input.evidenceRef !== undefined && (!input.evidenceRef.trim() || input.evidenceRef.length > 512))) {
    throw new SupplierCommerceRejectedError("Receipt declaration is invalid or outside allowed bounds");
  }

  return db.$transaction(async tx => {
    await requireSupplierAccess(tx, {
      supplierId: input.supplierId, principalId: input.principalId, capability: "INVENTORY_WRITE",
    }, now);
    const [product, location] = await Promise.all([
      tx.product.findUnique({ where: { id: input.productId }, select: { id: true, status: true } }),
      tx.inventoryLocation.findUnique({ where: { id: input.locationId },
        select: { id: true, isActive: true, locationType: true, custodianSupplierId: true } }),
    ]);
    if (!product || product.status !== "ACTIVE" || !location || !location.isActive ||
        (location.custodianSupplierId !== input.supplierId && location.locationType !== "PARTNER_HUB")) {
      throw new SupplierCommerceRejectedError("Product or receiving location is not eligible for this supplier");
    }
    let purchaseOrderLineId: string | null = null;
    if (input.purchaseOrderLineId !== undefined) {
      const line = await tx.purchaseOrderLine.findUnique({
        where: { id: input.purchaseOrderLineId },
        select: { id: true, productId: true, quantity: true, receivedQuantity: true,
          purchaseOrder: { select: { supplierId: true, status: true } } },
      });
      if (!line || line.productId !== product.id || line.purchaseOrder.supplierId !== input.supplierId ||
          !["ACKNOWLEDGED", "PARTIALLY_RECEIVED"].includes(line.purchaseOrder.status)) {
        throw new SupplierCommerceRejectedError("Receipt must reference this supplier's acknowledged purchase-order line");
      }
      const pending = await tx.supplierStockReceipt.aggregate({
        where: { purchaseOrderLineId: line.id, status: "PENDING_REVIEW" },
        _sum: { quantityMilli: true },
      });
      const pendingMilli = pending._sum.quantityMilli ?? 0n;
      const alreadyAcceptedMilli = BigInt(Math.round(Number(line.receivedQuantity.toString()) * 1000));
      if (alreadyAcceptedMilli + pendingMilli + BigInt(input.quantityMilli) >
          BigInt(Math.round(Number(line.quantity.toString()) * 1000))) {
        throw new SupplierCommerceRejectedError("Receipt would exceed the outstanding purchase-order quantity");
      }
      purchaseOrderLineId = line.id;
    }
    const receipt = await tx.supplierStockReceipt.create({
      data: { supplierId: input.supplierId, productId: product.id, locationId: location.id,
        submittedByPrincipalId: input.principalId, lotCode: input.lotCode.trim(),
        quantityMilli: BigInt(input.quantityMilli), expiryAt: input.expiryAt ?? null,
        temperatureMilliC: input.temperatureMilliC ?? null, evidenceRef: input.evidenceRef?.trim() ?? null,
        purchaseOrderLineId, status: "PENDING_REVIEW" },
      select: { id: true, status: true },
    });
    await tx.supplierAuditEvent.create({
      data: { supplierId: input.supplierId, principalId: input.principalId,
        action: "SUPPLIER_STOCK_RECEIPT_SUBMITTED", entityType: "SupplierStockReceipt",
        entityId: receipt.id, metadata: { productId: product.id, locationId: location.id,
          lotCode: input.lotCode.trim(), quantityMilli: input.quantityMilli,
          expiryAt: input.expiryAt?.toISOString() ?? "", evidenceProvided: Boolean(input.evidenceRef),
          purchaseOrderLineId: purchaseOrderLineId ?? "" },
        createdAt: now },
    });
    return { receiptId: receipt.id, status: "PENDING_REVIEW" as const };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
