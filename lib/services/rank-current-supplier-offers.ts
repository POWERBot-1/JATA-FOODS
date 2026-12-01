import { PrismaClient } from "@/generated/prisma/client";
import { rankSupplierOffers, type RankedSupplier } from "../domain/supplier-matching";

export class SupplierMatchingRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SupplierMatchingRequestError";
  }
}

export async function rankCurrentSupplierOffers(
  db: PrismaClient,
  input: {
    productId: string;
    requestedQuantityMilli: number;
    requestedCounty: string;
    requestedLocality: string;
    maximumLeadTimeHours: number;
    now?: Date;
  },
): Promise<RankedSupplier[]> {
  const now = input.now ?? new Date();
  if (!input.productId.trim() || !Number.isSafeInteger(input.requestedQuantityMilli) ||
      input.requestedQuantityMilli <= 0 || !input.requestedCounty.trim() ||
      !input.requestedLocality.trim() || !Number.isFinite(input.maximumLeadTimeHours) ||
      input.maximumLeadTimeHours <= 0 || !Number.isFinite(now.getTime())) {
    throw new SupplierMatchingRequestError("Valid product, quantity, delivery locality and lead-time limit are required");
  }

  const product = await db.product.findUnique({
    where: { id: input.productId },
    select: { id: true, status: true, requiresColdChain: true },
  });
  if (!product || product.status !== "ACTIVE") {
    throw new SupplierMatchingRequestError("Product is not active for sourcing");
  }

  const requestedQuantity = input.requestedQuantityMilli / 1000;
  const availabilityFreshAfter = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const offers = await db.supplierProduct.findMany({
    where: {
      productId: product.id,
      available: true,
      availableQuantity: { gte: requestedQuantity },
      minimumOrderQty: { lte: requestedQuantity },
      leadTimeHours: { not: null, lte: input.maximumLeadTimeHours },
      priceValidUntil: { gt: now },
      lastAvailabilityConfirmedAt: { gt: availabilityFreshAfter },
      ...(product.requiresColdChain ? { coldChainCapable: true } : {}),
      supplier: {
        status: "APPROVED",
        foodSafetyVerified: true,
        foodSafetyValidUntil: { gt: now },
      },
    },
    select: {
      id: true,
      unitCost: true,
      leadTimeHours: true,
      availableQuantity: true,
      capacityQuantity: true,
      allocatedQuantity: true,
      priceValidUntil: true,
      coldChainCapable: true,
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
    orderBy: [{ unitCost: "asc" }, { id: "asc" }],
    take: 100,
  });

  const candidates = offers.flatMap((offer) => {
    const unitCostMinor = Math.round(Number(offer.unitCost) * 100);
    const ceiling = offer.capacityQuantity === null || offer.availableQuantity.lessThan(offer.capacityQuantity)
      ? offer.availableQuantity : offer.capacityQuantity;
    const availableQuantity = Number(ceiling.sub(offer.allocatedQuantity));
    const leadTimeHours = offer.leadTimeHours;
    if (!Number.isSafeInteger(unitCostMinor) || unitCostMinor < 0 ||
        offer.allocatedQuantity.lessThan(0) || !Number.isFinite(availableQuantity) || availableQuantity < requestedQuantity || leadTimeHours === null ||
        !offer.priceValidUntil || !offer.supplier.foodSafetyValidUntil) return [];
    return [{
      supplierId: offer.supplier.id,
      supplierName: offer.supplier.tradingName || offer.supplier.legalName,
      unitCostMinor,
      leadTimeHours,
      availableQuantity,
      requestedQuantity,
      qualityScore: offer.supplier.qualityScore,
      onTimeRate: Number(offer.supplier.onTimeRate),
      approved: true,
      foodSafetyVerified: true,
      foodSafetyValidUntil: offer.supplier.foodSafetyValidUntil,
      priceValidUntil: offer.priceValidUntil,
      supplierCounty: offer.supplier.county,
      supplierLocality: offer.supplier.locality,
      coldChainCapable: offer.coldChainCapable,
    }];
  });

  return rankSupplierOffers(candidates, {
    requiresColdChain: product.requiresColdChain,
    maximumLeadTimeHours: input.maximumLeadTimeHours,
    requestedCounty: input.requestedCounty,
    requestedLocality: input.requestedLocality,
    now,
  });
}
