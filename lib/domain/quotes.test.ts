import { describe, expect, it } from "vitest";
import { buildQuoteDraft, type CatalogueOffer } from "./quotes";

const now = new Date("2026-11-28T10:00:00.000Z");
const buyer = { id: "buyer-1", status: "ACTIVE" as const };
const offer = (overrides: Partial<CatalogueOffer> = {}): CatalogueOffer => ({
  productId: "chicken-whole",
  productName: "Whole chicken",
  productStatus: "ACTIVE",
  buyerId: null,
  unitPriceMinor: 65000,
  currency: "KES",
  minimumQtyMilli: 1000,
  validFrom: new Date("2026-11-01T00:00:00.000Z"),
  validUntil: null,
  active: true,
  ...overrides,
});

describe("quote drafting", () => {
  it("builds a KES quote using a buyer-specific price over the standard price", () => {
    const result = buildQuoteDraft({
      buyer,
      offers: [offer(), offer({ buyerId: buyer.id, unitPriceMinor: 60000 })],
      requestedLines: [{ productId: "chicken-whole", quantityMilli: 2000 }],
      deliveryFeeMinor: 5000,
      discountMinor: 0,
      now,
      quoteValidityMinutes: 30,
    });
    expect(result.lines[0].unitPriceMinor).toBe(60000);
    expect(result.subtotalMinor).toBe(120000);
    expect(result.totalMinor).toBe(125000);
  });

  it("rejects inactive buyers and products without an eligible price", () => {
    expect(() => buildQuoteDraft({
      buyer: { ...buyer, status: "PENDING" },
      offers: [offer()],
      requestedLines: [{ productId: "chicken-whole", quantityMilli: 1000 }],
      deliveryFeeMinor: 0, discountMinor: 0, now, quoteValidityMinutes: 30,
    })).toThrow(/Buyer account/);

    expect(() => buildQuoteDraft({
      buyer,
      offers: [offer({ productStatus: "PAUSED" })],
      requestedLines: [{ productId: "chicken-whole", quantityMilli: 1000 }],
      deliveryFeeMinor: 0, discountMinor: 0, now, quoteValidityMinutes: 30,
    })).toThrow(/No valid active/);
  });

  it("rejects stale prices, minimum quantities and duplicate lines", () => {
    expect(() => buildQuoteDraft({
      buyer,
      offers: [offer({ validUntil: new Date("2026-11-28T09:59:59.000Z") })],
      requestedLines: [{ productId: "chicken-whole", quantityMilli: 1000 }],
      deliveryFeeMinor: 0, discountMinor: 0, now, quoteValidityMinutes: 30,
    })).toThrow(/No valid active/);

    expect(() => buildQuoteDraft({
      buyer,
      offers: [offer({ minimumQtyMilli: 2000 })],
      requestedLines: [{ productId: "chicken-whole", quantityMilli: 1000 }],
      deliveryFeeMinor: 0, discountMinor: 0, now, quoteValidityMinutes: 30,
    })).toThrow(/No valid active/);

    expect(() => buildQuoteDraft({
      buyer,
      offers: [offer()],
      requestedLines: [{ productId: "chicken-whole", quantityMilli: 1000 }, { productId: "chicken-whole", quantityMilli: 1000 }],
      deliveryFeeMinor: 0, discountMinor: 0, now, quoteValidityMinutes: 30,
    })).toThrow(/Duplicate/);
  });

  it("rejects a discount larger than subtotal and delivery", () => {
    expect(() => buildQuoteDraft({
      buyer,
      offers: [offer()],
      requestedLines: [{ productId: "chicken-whole", quantityMilli: 1000 }],
      deliveryFeeMinor: 0, discountMinor: 65001, now, quoteValidityMinutes: 30,
    })).toThrow(/Discount/);
  });
});
