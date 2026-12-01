import { describe, expect, it, vi } from "vitest";
import { releaseStockReservation, reserveSupplierOrJataStock } from "./stock-reservations";

describe("stock reservation input boundary", () => {
  it("rejects absent order scope, quantities, keys and malformed expiry before transaction", async () => {
    const transaction = vi.fn();
    const db = { $transaction: transaction } as never;
    const base = { authorization: {} as never, tenantId: "tenant", lotId: "lot", orderLineId: "line",
      idempotencyKey: "key", quantityMilli: 1000, expiresAt: new Date() };
    for (const bad of [{ orderLineId: "" }, { tenantId: "" }, { lotId: "" }, { idempotencyKey: "" },
      { quantityMilli: 0 }, { quantityMilli: 1.1 }, { quantityMilli: Number.MAX_SAFE_INTEGER }, { expiresAt: new Date(NaN) }]) {
      await expect(reserveSupplierOrJataStock(db, { ...base, ...bad })).rejects.toThrow();
    }
    expect(transaction).not.toHaveBeenCalled();
  });
  it("rejects an unscoped release before transaction", async () => {
    const transaction = vi.fn();
    await expect(releaseStockReservation({ $transaction: transaction } as never,
      { authorization: {} as never, tenantId: "", reservationId: "r" })).rejects.toThrow();
    expect(transaction).not.toHaveBeenCalled();
  });
});
