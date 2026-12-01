import { describe, expect, it, vi } from "vitest";
import { acknowledgeOwnPurchaseOrder } from "./supplier-order-acknowledgement";

describe("supplier acknowledgement input boundary", () => {
  it("rejects missing identifiers and acknowledgement evidence before opening a transaction", async () => {
    const transaction = vi.fn();
    const db = { $transaction: transaction } as never;
    const base = { purchaseOrderId: "po", supplierId: "supplier", authorization: {} as never, acknowledgementReference: "reference" };
    for (const bad of [{ purchaseOrderId: "" }, { supplierId: "" }, { acknowledgementReference: "" }, { acknowledgementReference: "a".repeat(161) }]) {
      await expect(acknowledgeOwnPurchaseOrder(db, { ...base, ...bad })).rejects.toThrow();
    }
    expect(transaction).not.toHaveBeenCalled();
  });
});
