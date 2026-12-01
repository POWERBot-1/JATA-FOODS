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
  foodSafetyValidUntil: Date | null;
  priceValidUntil: Date | null;
  supplierCounty: string;
  supplierLocality: string;
  coldChainCapable: boolean;
}

export interface SupplierMatchRequest {
  requiresColdChain: boolean;
  maximumLeadTimeHours: number;
  requestedCounty: string;
  requestedLocality: string;
  now: Date;
}

export interface RankedSupplier extends SupplierOffer {
  score: number;
}

function finiteInRange(value: number, min: number, max: number): boolean {
  return Number.isFinite(value) && value >= min && value <= max;
}

function geographicScore(offer: SupplierOffer, request: SupplierMatchRequest): number {
  const sameCounty = offer.supplierCounty.trim().toLocaleLowerCase() === request.requestedCounty.trim().toLocaleLowerCase();
  const sameLocality = offer.supplierLocality.trim().toLocaleLowerCase() === request.requestedLocality.trim().toLocaleLowerCase();
  if (sameCounty && sameLocality) return 100;
  if (sameCounty) return 75;
  return 25;
}

export function rankSupplierOffers(
  offers: SupplierOffer[],
  request: SupplierMatchRequest,
): RankedSupplier[] {
  if (!Number.isFinite(request.maximumLeadTimeHours) || request.maximumLeadTimeHours <= 0 ||
      !Number.isFinite(request.now.getTime()) || !request.requestedCounty.trim() ||
      !request.requestedLocality.trim()) {
    throw new RangeError("A valid delivery locality, timestamp and positive maximum lead time are required");
  }

  const eligible = offers.filter((offer) =>
    offer.approved &&
    offer.foodSafetyVerified &&
    offer.foodSafetyValidUntil !== null &&
    offer.foodSafetyValidUntil > request.now &&
    offer.priceValidUntil !== null &&
    offer.priceValidUntil > request.now &&
    (!request.requiresColdChain || offer.coldChainCapable) &&
    offer.availableQuantity >= offer.requestedQuantity &&
    offer.requestedQuantity > 0 &&
    offer.unitCostMinor >= 0 &&
    Number.isFinite(offer.unitCostMinor) &&
    offer.leadTimeHours >= 0 &&
    offer.leadTimeHours <= request.maximumLeadTimeHours &&
    finiteInRange(offer.qualityScore, 0, 100) &&
    finiteInRange(offer.onTimeRate, 0, 1) &&
    Boolean(offer.supplierCounty.trim()) &&
    Boolean(offer.supplierLocality.trim())
  );

  const scored = eligible.map((offer) => {
    const priceScore = 1 / (1 + offer.unitCostMinor / 10000);
    const leadScore = 1 - offer.leadTimeHours / request.maximumLeadTimeHours;
    const localityScore = geographicScore(offer, request) / 100;
    const score = Math.round(
      (priceScore * 0.25 + leadScore * 0.15 +
        (offer.qualityScore / 100) * 0.25 + offer.onTimeRate * 0.15 +
        localityScore * 0.20) * 10000,
    ) / 100;
    return { ...offer, score };
  });

  return scored.sort((a, b) =>
    b.score - a.score ||
    a.unitCostMinor - b.unitCostMinor ||
    a.leadTimeHours - b.leadTimeHours ||
    a.supplierId.localeCompare(b.supplierId),
  );
}
