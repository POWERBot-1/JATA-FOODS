import { describe, expect, it, vi } from "vitest";
import { createSupplierProcurementDrafts } from "./supplier-procurement-drafts";

describe("supplier draft input boundary", () => {
  it("rejects invalid plans and duplicate line assignments before starting a transaction", async () => {
    const transaction = vi.fn();
    const db = { $transaction: transaction } as never;
    const base = { customerOrderId: "order", planKey: "plan_12345", authorization: {} as never,
      assignments: [{ orderLineId: "line", supplierId: "supplier" }] };
    for (const bad of [{ planKey: "short" }, { customerOrderId: "" }, { assignments: [] },
      { assignments: [base.assignments[0], base.assignments[0]] }]) {
      await expect(createSupplierProcurementDrafts(db, { ...base, ...bad })).rejects.toThrow();
    }
    expect(transaction).not.toHaveBeenCalled();
  });
});
