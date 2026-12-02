import { describe, expect, it } from "vitest";
import { parseBuyerCartQuantity, BuyerCartInputError } from "@/lib/services/customer-buyer-cart";

describe("buyer cart quantity validation", () => {
  it("accepts positive quantities up to three decimal places", () => {
    expect(parseBuyerCartQuantity(1)).toBe("1.000");
    expect(parseBuyerCartQuantity(0.125)).toBe("0.125");
    expect(parseBuyerCartQuantity(12.5)).toBe("12.500");
  });

  it("rejects zero, negative, non-finite, excessive and over-precision quantities", () => {
    for (const value of [0, -1, NaN, Infinity, 1.0001, 1000000000, "2", null]) {
      expect(() => parseBuyerCartQuantity(value)).toThrow(BuyerCartInputError);
    }
  });
});
