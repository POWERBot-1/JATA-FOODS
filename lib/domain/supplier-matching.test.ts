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
};

describe("supplier matching", () => {
  it("ranks eligible offers using price, lead time, quality and reliability", () => {
    const result = rankSupplierOffers([
      base,
      { ...base, supplierId: "s2", supplierName: "Cheaper but lower quality", unitCostMinor: 20000, qualityScore: 60, onTimeRate: 0.7, leadTimeHours: 16 },
    ], { requiresColdChain: true, maximumLeadTimeHours: 24 });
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
});
