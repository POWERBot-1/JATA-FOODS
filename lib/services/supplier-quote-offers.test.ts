import { describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import {
  SupplierQuoteOfferRejectedError,
  supplierCanQuoteRequestedQuantity,
  validateSupplierQuoteOfferSubmission,
} from "@/lib/services/supplier-quote-offers";

const now = new Date("2026-12-02T12:00:00.000Z");
const validUntil = new Date("2026-12-05T12:00:00.000Z");
const base = {
  available: true,
  currency: "KES",
  availableQuantity: new Prisma.Decimal("100"),
  remainingCapacity: new Prisma.Decimal("80"),
  minimumOrderQty: new Prisma.Decimal("5"),
  requestedQuantity: new Prisma.Decimal("20"),
  priceValidUntil: new Date("2026-12-06T12:00:00.000Z"),
  lastAvailabilityConfirmedAt: new Date("2026-12-02T11:00:00.000Z"),
  coldChainCapable: true,
  requiresColdChain: true,
  validUntil,
  now,
};

describe("supplier quote offer eligibility", () => {
  it("accepts a current KES offer with enough confirmed remaining capacity", () => {
    expect(supplierCanQuoteRequestedQuantity(base)).toBe(true);
  });

  it("fails closed for stale availability, insufficient capacity or minimum-order mismatch", () => {
    expect(supplierCanQuoteRequestedQuantity({ ...base, lastAvailabilityConfirmedAt: new Date("2026-11-30T00:00:00Z") })).toBe(false);
    expect(supplierCanQuoteRequestedQuantity({ ...base, remainingCapacity: new Prisma.Decimal("19.999") })).toBe(false);
    expect(supplierCanQuoteRequestedQuantity({ ...base, minimumOrderQty: new Prisma.Decimal("21") })).toBe(false);
  });

  it("requires price validity to cover the whole quote validity and cold-chain capability", () => {
    expect(supplierCanQuoteRequestedQuantity({ ...base, priceValidUntil: new Date("2026-12-04T00:00:00Z") })).toBe(false);
    expect(supplierCanQuoteRequestedQuantity({ ...base, coldChainCapable: false })).toBe(false);
  });

  it("rejects malformed request numbers and quote validity outside 30 days", () => {
    expect(() => validateSupplierQuoteOfferSubmission("JQR-invalid", validUntil, now)).toThrow(SupplierQuoteOfferRejectedError);
    expect(() => validateSupplierQuoteOfferSubmission("JQR-1234567890ABCDEF", new Date("2027-01-10T12:00:00Z"), now))
      .toThrow(SupplierQuoteOfferRejectedError);
  });

  it("accepts a canonical request number and bounded validity", () => {
    expect(validateSupplierQuoteOfferSubmission("JQR-1234567890ABCDEF", validUntil, now))
      .toEqual({ requestNumber: "JQR-1234567890ABCDEF", validUntil });
  });
});
