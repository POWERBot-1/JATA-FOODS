import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isRecentMfaVerification } from "./staff-sessions";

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
  actorStaffUserId: string;
  staffSessionId: string;
  mfaVerifiedAt: Date;
  now?: Date;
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
  const now = input.now ?? new Date();
  const capacity = input.capacityQuantityMilli ?? input.availableQuantityMilli;
  if (!input.supplierId.trim() || !input.productId.trim() || !input.actorStaffUserId.trim() ||
      !input.staffSessionId.trim() || !Number.isFinite(now.getTime()) ||
      !isRecentMfaVerification(input.mfaVerifiedAt, now) ||
      !Number.isSafeInteger(input.unitCostMinor) || input.unitCostMinor <= 0 || input.unitCostMinor > 100_000_000 ||
      !Number.isSafeInteger(input.minimumOrderQtyMilli) || input.minimumOrderQtyMilli <= 0 ||
      input.minimumOrderQtyMilli > 1_000_000_000 ||
      !Number.isInteger(input.leadTimeHours) || input.leadTimeHours < 0 || input.leadTimeHours > 720 ||
      !Number.isSafeInteger(input.availableQuantityMilli) || input.availableQuantityMilli < 0 ||
      input.availableQuantityMilli > 1_000_000_000 ||
      !Number.isSafeInteger(capacity) || capacity < input.availableQuantityMilli ||
      capacity > 1_000_000_000 ||
      !(input.priceValidUntil instanceof Date) || !Number.isFinite(input.priceValidUntil.getTime()) ||
      input.priceValidUntil <= now || input.priceValidUntil.getTime() > now.getTime() + 90 * 24 * 60 * 60 * 1000 ||
      (input.available && input.availableQuantityMilli <= 0) ||
      (input.supplierSku && (input.supplierSku.trim().length === 0 || input.supplierSku.length > 64))) {
    throw new SupplierOfferRejectedError("Supplier offer fields are invalid or outside allowed bounds");
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(async (tx) => {
        const session = await tx.staffSession.findUnique({
          where: { id: input.staffSessionId },
          select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true },
        });
        if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
            session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
          throw new SupplierOfferRejectedError();
        }

        const actor = await tx.staffUser.findUnique({
          where: { id: input.actorStaffUserId },
          select: {
            id: true,
            status: true,
            role: true,
            mfaEnforced: true,
            mfaCredential: { select: { verifiedAt: true, enabledAt: true } },
          },
        });
        if (!actor || actor.status !== "ACTIVE" || !actor.mfaEnforced ||
            !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
            input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
            input.mfaVerifiedAt < actor.mfaCredential.enabledAt ||
            (actor.role !== "OWNER" && actor.role !== "PROCUREMENT")) {
          throw new SupplierOfferRejectedError();
        }

        if (actor.role !== "OWNER" && actor.role !== "PROCUREMENT") throw new SupplierOfferRejectedError();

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
            actorId: actor.id,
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
