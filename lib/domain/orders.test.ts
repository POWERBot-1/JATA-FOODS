import { describe, expect, it } from "vitest";
import { canMarkOrderPaid, canTransitionOrder, transitionOrder } from "./orders";

describe("order state machine", () => {
  it("allows a valid confirmed-to-payment transition", () => {
    expect(transitionOrder("CONFIRMED", "AWAITING_PAYMENT")).toBe("AWAITING_PAYMENT");
  });

  it("rejects dispatch before payment", () => {
    expect(canTransitionOrder("CONFIRMED", "DISPATCHED")).toBe(false);
    expect(() => transitionOrder("CONFIRMED", "DISPATCHED")).toThrow();
  });

  it("requires server-side payment verification before marking paid", () => {
    expect(canMarkOrderPaid(false)).toBe(false);
    expect(canMarkOrderPaid(true)).toBe(true);
  });

  it("does not allow reopening a terminal refunded order", () => {
    expect(canTransitionOrder("REFUNDED", "PAID")).toBe(false);
  });
});
