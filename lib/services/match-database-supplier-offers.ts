import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { rankSupplierOffers, type SupplierMatchRequest, type SupplierOffer } from "@/lib/domain/supplier-matching";

export interface MatchDatabaseSupplierOffersInput extends Omit<SupplierMatchRequest, "now"> {
  productId: string;
  requestedQuantity: number;
  now?: Date;
}

export async function matchDatabaseSupplierOffers(
  db: PrismaClient,
  input: MatchDatabaseSupplierOffersInput,
) {
  if (!input.productId.trim() || !Number.isFinite(input.requestedQuantity) || input.requestedQuantity <= 0) {
    throw new RangeError("Product and positive requested quantity are required");
  }
  const now = input.now ?? new Date();
  const offers = await db.supplierProduct.findMany({
    where: {
      productId: input.productId,
      available: true,
      supplier: {
        status: "APPROVED",
        foodSafetyVerified: true,
        foodSafetyValidUntil: { gt: now },
      },
    },
    select: {
      id: true,
      unitCost: true,
      currency: true,
      minimumOrderQty: true,
      availableQuantity: true,
      leadTimeHours: true,
      capacityQuantity: true,
      coldChainCapable: true,
      lastAvailabilityConfirmedAt: true,
      priceValidUntil: true,
      supplier: {
        select: {
          id: true,
          legalName: true,
          tradingName: true,
          county: true,
          locality: true,
          qualityScore: true,
          onTimeRate: true,
          foodSafetyValidUntil: true,
        },
      },
    },
  });

  const eligible: SupplierOffer[] = offers.filter((offer) => {
    const available = Number(offer.availableQuantity);
    const capacity = offer.capacityQuantity === null ? null : Number(offer.capacityQuantity);
    const recentlyConfirmed = !!offer.lastAvailabilityConfirmedAt &&
      now.getTime() - offer.lastAvailabilityConfirmedAt.getTime() <= 24 * 60 * 60 * 1000;
    return available >= input.requestedQuantity &&
      (capacity === null || capacity >= input.requestedQuantity) &&
      Number(offer.minimumOrderQty) <= input.requestedQuantity &&
      recentlyConfirmed &&
      !!offer.priceValidUntil && offer.priceValidUntil > now &&
      !!offer.supplier.foodSafetyValidUntil && offer.supplier.foodSafetyValidUntil > now;
  }).map((offer) => ({
    supplierId: offer.supplier.id,
    supplierName: offer.supplier.tradingName || offer.supplier.legalName,
    unitCostMinor: Math.round(Number(offer.unitCost) * 100),
    leadTimeHours: offer.leadTimeHours ?? input.maximumLeadTimeHours + 1,
    availableQuantity: Number(offer.availableQuantity),
    requestedQuantity: input.requestedQuantity,
    qualityScore: offer.supplier.qualityScore,
    onTimeRate: Number(offer.supplier.onTimeRate),
    approved: true,
    foodSafetyVerified: true,
    foodSafetyValidUntil: offer.supplier.foodSafetyValidUntil,
    priceValidUntil: offer.priceValidUntil,
    supplierCounty: offer.supplier.county,
    supplierLocality: offer.supplier.locality,
    coldChainCapable: offer.coldChainCapable,
  }));

  return rankSupplierOffers(eligible, { ...input, now });
}
