import { describe, expect, it } from "vitest";
import {
  BuyerQuoteWithdrawalInputError,
  canWithdrawBuyerQuoteRequest,
  validateBuyerQuoteRequestNumber,
} from "@/lib/services/customer-buyer-quote-withdrawal";

describe("buyer quote request withdrawal", () => {
  it("allows withdrawal only before a seller quote is issued", () => {
    expect(canWithdrawBuyerQuoteRequest("SUBMITTED")).toBe(true);
    expect(canWithdrawBuyerQuoteRequest("UNDER_REVIEW")).toBe(true);
    for (const status of ["QUOTED", "WITHDRAWN", "CLOSED", "ACCEPTED", "EXPIRED"]) {
      expect(canWithdrawBuyerQuoteRequest(status)).toBe(false);
    }
  });

  it("accepts only canonical quote request numbers", () => {
    expect(validateBuyerQuoteRequestNumber("JQR-1234567890ABCDEF")).toBe("JQR-1234567890ABCDEF");
    for (const value of [undefined, null, "", "jqr-1234567890abcdef", "JQR-short", 123]) {
      expect(() => validateBuyerQuoteRequestNumber(value)).toThrow(BuyerQuoteWithdrawalInputError);
    }
  });
});
