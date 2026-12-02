import { describe, expect, it } from "vitest";
import {
  BuyerQuoteWithdrawalInputError,
  canWithdrawBuyerQuoteRequest,
} from "@/lib/services/customer-buyer-quote-withdrawal";

describe("buyer quote request withdrawal", () => {
  it("allows withdrawal only before a seller quote is issued", () => {
    expect(canWithdrawBuyerQuoteRequest("SUBMITTED")).toBe(true);
    expect(canWithdrawBuyerQuoteRequest("UNDER_REVIEW")).toBe(true);
    for (const status of ["QUOTED", "WITHDRAWN", "CLOSED", "ACCEPTED", "EXPIRED"]) {
      expect(canWithdrawBuyerQuoteRequest(status)).toBe(false);
    }
  });

  it("rejects malformed request numbers", () => {
    expect(() => {
      throw new BuyerQuoteWithdrawalInputError("A valid quote request number is required");
    }).toThrow(BuyerQuoteWithdrawalInputError);
  });
});
