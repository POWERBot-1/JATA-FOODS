import { describe, expect, it } from "vitest";
import {
  BuyerQuoteRequestInputError,
  validateBuyerQuoteRequestNumber,
  validateQuoteRequestIdempotencyKey,
} from "@/lib/services/customer-buyer-quote-requests";

describe("buyer quote request identifiers", () => {
  it("accepts canonical quote request numbers", () => {
    expect(validateBuyerQuoteRequestNumber("JQR-1234567890ABCDEF")).toBe("JQR-1234567890ABCDEF");
  });

  it("rejects malformed quote request numbers", () => {
    for (const value of [undefined, null, "", "jqr-1234567890abcdef", "JQR-short", 123]) {
      expect(() => validateBuyerQuoteRequestNumber(value)).toThrow(BuyerQuoteRequestInputError);
    }
  });

  it("accepts bounded opaque idempotency keys", () => {
    expect(validateQuoteRequestIdempotencyKey("request-123")).toBe("request-123");
  });
});
