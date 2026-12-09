import { describe, expect, it } from "vitest";
import { BuyerDeliverySiteInputError, validateBuyerDeliverySiteInput } from "@/lib/services/customer-buyer-delivery-sites";

describe("buyer delivery-site input", () => {
  it("normalizes required address fields and optional instructions", () => {
    expect(validateBuyerDeliverySiteInput({
      label: "  Main Shop ", county: " Kajiado ", locality: "Kitengela",
      addressText: "Near the main road", instructions: " Call on arrival ",
    })).toEqual({
      label: "Main Shop", county: "Kajiado", locality: "Kitengela",
      addressText: "Near the main road", instructions: "Call on arrival",
      latitude: null, longitude: null,
    });
  });

  it("accepts paired valid coordinates", () => {
    expect(validateBuyerDeliverySiteInput({
      label: "Warehouse", county: "Nairobi", locality: "Industrial Area",
      addressText: "Gate 3", latitude: -1.2864, longitude: 36.8172,
    }).latitude).toBe(-1.2864);
  });

  it("rejects missing fields, oversized strings and invalid coordinates", () => {
    const valid = { label: "Shop", county: "Kajiado", locality: "Kitengela", addressText: "Block A" };
    for (const input of [
      { ...valid, label: " " },
      { ...valid, county: "c".repeat(81) },
      { ...valid, latitude: 1 },
      { ...valid, latitude: 91, longitude: 36 },
      { ...valid, latitude: "1", longitude: 36 },
    ]) expect(() => validateBuyerDeliverySiteInput(input)).toThrow(BuyerDeliverySiteInputError);
  });
});
