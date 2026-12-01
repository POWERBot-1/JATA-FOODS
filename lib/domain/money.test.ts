import { describe, expect, it } from "vitest";
import { calculateLineTotal, calculateOrderTotal } from "./money";

describe("money calculations in integer minor units", () => {
  it("calculates order totals without floating point currency arithmetic", () => {
    expect(calculateOrderTotal({ subtotalMinor: 125050, deliveryFeeMinor: 15000, discountMinor: 5000 })).toBe(135050);
  });

  it("rounds fractional quantity half-up to a minor unit", () => {
    expect(calculateLineTotal(101, 1500)).toBe(152);
  });

  it("rejects discounts greater than gross", () => {
    expect(() => calculateOrderTotal({ subtotalMinor: 100, deliveryFeeMinor: 0, discountMinor: 101 })).toThrow();
  });

  it("rejects negative or fractional minor-unit amounts", () => {
    expect(() => calculateOrderTotal({ subtotalMinor: -1, deliveryFeeMinor: 0, discountMinor: 0 })).toThrow();
    expect(() => calculateLineTotal(10.5, 1000)).toThrow();
  });
});
