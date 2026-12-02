import { describe, expect, it } from "vitest";
import { BuyerQuoteRequestInputError, validateQuoteRequestIdempotencyKey } from "@/lib/services/customer-buyer-quote-requests";

describe("buyer quote request idempotency key", () => {
  it("accepts bounded opaque idempotency keys", () => {
    expect(validateQuoteRequestIdempotencyKey("request-123")).toBe("request-123");
    expect(validateQuoteRequestIdempotencyKey("550e8400-e29b-41d4-a716-446655440000")).toContain("550e8400");
  });

  it("rejects missing, short, long and unsafe keys", () => {
    for (const value of [undefined, null, "", "short", "bad key!", "x".repeat(129), 123]) {
      expect(() => validateQuoteRequestIdempotencyKey(value)).toThrow(BuyerQuoteRequestInputError);
    }
  });
});
