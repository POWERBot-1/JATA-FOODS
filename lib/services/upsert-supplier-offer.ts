import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertStaffAuthorizationFresh, lockStaffAuthorization, type StaffAuthorization } from "./staff-authorization-transaction";
import { assertOfferCapacityLedger, lockOffers } from "./supplier-capacity";

export interface UpsertSupplierOfferInput {
  supplierId: string;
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
  authorization: StaffAuthorization;
}

export class SupplierOfferRejectedError extends Error {
  constructor(message = "Supplier offer is not authorized or is not eligible for publication") {
    super(message);
    this.name = "SupplierOfferRejectedError";
  }
}

export async function upsertSupplierOffer(
  db: PrismaClient,
  input: UpsertSupplierOfferInput,
): Promise<{ offerId: string; created: boolean }> {
  const capacity = input.capacityQuantityMilli ?? input.availableQuantityMilli;
  if (!input.supplierId.trim() || !input.productId.trim() ||
      !Number.isSafeInteger(input.unitCostMinor) || input.unitCostMinor <= 0 || input.unitCostMinor > 100_000_000 ||
      !Number.isSafeInteger(input.minimumOrderQtyMilli) || input.minimumOrderQtyMilli <= 0 ||
      input.minimumOrderQtyMilli > 1_000_000_000 ||
      !Number.isInteger(input.leadTimeHours) || input.leadTimeHours < 0 || input.leadTimeHours > 720 ||
      !Number.isSafeInteger(input.availableQuantityMilli) || input.availableQuantityMilli < 0 ||
      input.availableQuantityMilli > 1_000_000_000 ||
      !Number.isSafeInteger(capacity) || capacity < input.availableQuantityMilli ||
      capacity > 1_000_000_000 ||
      !(input.priceValidUntil instanceof Date) || !Number.isFinite(input.priceValidUntil.getTime()) ||
      (input.available && input.availableQuantityMilli <= 0) ||
      (input.supplierSku && (input.supplierSku.trim().length === 0 || input.supplierSku.length > 64))) {
    throw new SupplierOfferRejectedError("Supplier offer fields are invalid or outside allowed bounds");
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(async (tx) => {
        const actor = await lockStaffAuthorization(tx, input.authorization, "OFFER_WRITE");
        const now = actor.checkedAt;
        if (input.priceValidUntil <= now || input.priceValidUntil.getTime() > now.getTime() + 90 * 24 * 60 * 60 * 1000) {
          throw new SupplierOfferRejectedError("Supplier offer validity is out of range");
        }

        const supplier = await tx.supplier.findUnique({
          where: { id: input.supplierId },
          select: { id: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true },
        });
        if (!supplier || supplier.status !== "APPROVED" || !supplier.foodSafetyVerified ||
            !supplier.foodSafetyValidUntil || supplier.foodSafetyValidUntil <= now) {
          throw new SupplierOfferRejectedError("Only approved suppliers with current food-safety evidence may publish offers");
        }

        const product = await tx.product.findUnique({
          where: { id: input.productId },
          select: { id: true, status: true, requiresColdChain: true },
        });
        if (!product || product.status !== "ACTIVE" ||
            (product.requiresColdChain && input.available && !input.coldChainCapable)) {
          throw new SupplierOfferRejectedError("Product is inactive or its cold-chain requirements are not met");
        }

        const existing = await tx.supplierProduct.findUnique({
          where: { supplierId_productId: { supplierId: supplier.id, productId: product.id } },
          select: { id: true },
        });
        if (existing) {
          await lockOffers(tx, [existing.id]);
          const ledger = await assertOfferCapacityLedger(tx, existing.id);
          if (ledger.allocated.greaterThan(new Prisma.Decimal(input.availableQuantityMilli).div(1000)) ||
              ledger.allocated.greaterThan(new Prisma.Decimal(capacity).div(1000))) {
            throw new SupplierOfferRejectedError("Offer cannot be reduced below reserved and committed capacity");
          }
        }
        const data = {
          supplierSku: input.supplierSku?.trim() || null,
          unitCost: input.unitCostMinor / 100,
          currency: "KES",
          minimumOrderQty: input.minimumOrderQtyMilli / 1000,
          leadTimeHours: input.leadTimeHours,
          available: input.available,
          availableQuantity: input.availableQuantityMilli / 1000,
          capacityQuantity: capacity / 1000,
          coldChainCapable: input.coldChainCapable,
          lastAvailabilityConfirmedAt: now,
          priceValidUntil: input.priceValidUntil,
        };
        const offer = existing
          ? await tx.supplierProduct.update({
              where: { id: existing.id },
              data,
              select: { id: true },
            })
          : await tx.supplierProduct.create({
              data: { supplierId: supplier.id, productId: product.id, ...data },
              select: { id: true },
            });

        await tx.auditEvent.create({
          data: {
            actorId: actor.staffUserId,
            action: existing ? "SUPPLIER_OFFER_UPDATED" : "SUPPLIER_OFFER_CREATED",
            entityType: "SupplierProduct",
            entityId: offer.id,
            metadata: {
              supplierId: supplier.id,
              productId: product.id,
              currency: "KES",
              unitCostMinor: input.unitCostMinor,
              minimumOrderQtyMilli: input.minimumOrderQtyMilli,
              available: input.available,
              availableQuantityMilli: input.availableQuantityMilli,
              capacityQuantityMilli: capacity,
              coldChainCapable: input.coldChainCapable,
              priceValidUntil: input.priceValidUntil.toISOString(),
            },
            createdAt: now,
          },
        });
        const finalNow = await assertStaffAuthorizationFresh(tx, actor);
        if (input.priceValidUntil <= finalNow || supplier.foodSafetyValidUntil <= finalNow) {
          throw new SupplierOfferRejectedError("Offer or supplier evidence expired during publication");
        }
        return { offerId: offer.id, created: !existing };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034" && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Supplier offer transaction retry limit exceeded");
}
