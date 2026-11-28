export interface SupplierOffer {
  supplierId: string;
  supplierName: string;
  unitCostMinor: number;
  leadTimeHours: number;
  availableQuantity: number;
  requestedQuantity: number;
  qualityScore: number; // 0..100, evidence-backed operational score
  onTimeRate: number; // 0..1
  approved: boolean;
  foodSafetyVerified: boolean;
  coldChainCapable: boolean;
}

export interface SupplierMatchRequest {
  requiresColdChain: boolean;
  maximumLeadTimeHours: number;
}

export interface RankedSupplier extends SupplierOffer {
  score: number;
}

function finiteInRange(value: number, min: number, max: number): boolean {
  return Number.isFinite(value) && value >= min && value <= max;
}

export function rankSupplierOffers(
  offers: SupplierOffer[],
  request: SupplierMatchRequest,
): RankedSupplier[] {
  if (!Number.isFinite(request.maximumLeadTimeHours) || request.maximumLeadTimeHours <= 0) {
    throw new RangeError("maximumLeadTimeHours must be positive");
  }

  const eligible = offers.filter((offer) =>
    offer.approved &&
    offer.foodSafetyVerified &&
    (!request.requiresColdChain || offer.coldChainCapable) &&
    offer.availableQuantity >= offer.requestedQuantity &&
    offer.requestedQuantity > 0 &&
    offer.unitCostMinor >= 0 &&
    Number.isFinite(offer.unitCostMinor) &&
    offer.leadTimeHours >= 0 &&
    offer.leadTimeHours <= request.maximumLeadTimeHours &&
    finiteInRange(offer.qualityScore, 0, 100) &&
    finiteInRange(offer.onTimeRate, 0, 1)
  );

  const scored = eligible.map((offer) => {
    const priceScore = 1 / (1 + offer.unitCostMinor / 10000);
    const leadScore = 1 - offer.leadTimeHours / request.maximumLeadTimeHours;
    const score = Math.round(
      (priceScore * 0.30 + leadScore * 0.20 +
        (offer.qualityScore / 100) * 0.30 + offer.onTimeRate * 0.20) * 10000,
    ) / 100;
    return { ...offer, score };
  });

  return scored.sort((a, b) => b.score - a.score || a.unitCostMinor - b.unitCostMinor);
}
