import { describe, expect, it } from "vitest";
import { rankSupplierOffers, type SupplierOffer } from "./supplier-matching";

const base: SupplierOffer = {
  supplierId: "s1",
  supplierName: "Verified Poultry Co-op",
  unitCostMinor: 25000,
  leadTimeHours: 8,
  availableQuantity: 100,
  requestedQuantity: 30,
  qualityScore: 95,
  onTimeRate: 0.96,
  approved: true,
  foodSafetyVerified: true,
  coldChainCapable: true,
  foodSafetyValidUntil: new Date("2027-12-01T00:00:00.000Z"),
  priceValidUntil: new Date("2027-12-01T00:00:00.000Z"),
  supplierCounty: "Kajiado",
  supplierLocality: "Kitengela",
};

const request = {
  requiresColdChain: true,
  maximumLeadTimeHours: 24,
  requestedCounty: "Kajiado",
  requestedLocality: "Kitengela",
  now: new Date("2026-11-28T12:00:00.000Z"),
};

describe("supplier matching", () => {
  it("ranks eligible offers using price, lead time, quality and reliability", () => {
    const result = rankSupplierOffers([
      base,
      { ...base, supplierId: "s2", supplierName: "Cheaper but lower quality", unitCostMinor: 20000, qualityScore: 60, onTimeRate: 0.7, leadTimeHours: 16 },
    ], request);
    expect(result).toHaveLength(2);
    expect(result[0].supplierId).toBe("s1");
  });

  it("excludes unapproved or food-safety-unverified suppliers", () => {
    const result = rankSupplierOffers([
      base,
      { ...base, supplierId: "s2", approved: false },
      { ...base, supplierId: "s3", foodSafetyVerified: false },
    ], { requiresColdChain: true, maximumLeadTimeHours: 24 });
    expect(result.map((offer) => offer.supplierId)).toEqual(["s1"]);
  });

  it("excludes offers that cannot satisfy requested cold-chain or quantity", () => {
    const result = rankSupplierOffers([
      base,
      { ...base, supplierId: "s2", coldChainCapable: false },
      { ...base, supplierId: "s3", availableQuantity: 10 },
    ], { requiresColdChain: true, maximumLeadTimeHours: 24 });
    expect(result).toHaveLength(1);
  });
  it("excludes expired prices and expired food-safety evidence", () => {
    const result = rankSupplierOffers([
      base,
      { ...base, supplierId: "expired-price", priceValidUntil: new Date(request.now.getTime() - 1) },
      { ...base, supplierId: "expired-safety", foodSafetyValidUntil: new Date(request.now.getTime() - 1) },
    ], request);
    expect(result.map((offer) => offer.supplierId)).toEqual(["s1"]);
  });

  it("prefers offers in the requested locality when commercial factors are equal", () => {
    const result = rankSupplierOffers([
      { ...base, supplierId: "remote", supplierCounty: "Nairobi", supplierLocality: "Westlands" },
      { ...base, supplierId: "local", supplierCounty: "Kajiado", supplierLocality: "Kitengela" },
    ], request);
    expect(result.map((offer) => offer.supplierId)).toEqual(["local", "remote"]);
  });

});
