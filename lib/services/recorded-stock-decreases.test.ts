import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { hasRecordedDecreaseMismatch } from "./recorded-stock-decreases";

const decimal = (value: string) => new Prisma.Decimal(value);
const lot = (available: string, reserved: string) => ({ id: "lot", locationId: "location", quantityReceived: decimal("5"),
  quantityAvailable: decimal(available), quantityReserved: decimal(reserved) });
function fixture(decrease: string | null, ambiguous = 0) {
  const tx = { stockMovement: {
    aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: decrease === null ? null : decimal(decrease) } }),
    count: vi.fn().mockResolvedValue(ambiguous),
  } };
  return { tx, check: (balance: ReturnType<typeof lot>) => hasRecordedDecreaseMismatch(tx as never, balance) };
}

describe("recorded stock decrease upper bound", () => {
  it("accepts a balanced ledger and allows a lower total after a non-restoring release", async () => {
    const { check } = fixture("1");
    await expect(check(lot("3", "1"))).resolves.toBe(false);
    await expect(check(lot("3", "0"))).resolves.toBe(false);
    await expect(fixture(null).check(lot("5", "0"))).resolves.toBe(false);
  });
  it("rejects an overstatement with exact milli-unit arithmetic", async () => {
    const { check } = fixture("0.001");
    await expect(check(lot("4.999", "0"))).resolves.toBe(false);
    await expect(check(lot("5", "0"))).resolves.toBe(true);
  });
  it("rejects ambiguous rows and non-finite sums or balances", async () => {
    const { tx, check } = fixture("1", 1);
    await expect(check(lot("3", "0"))).resolves.toBe(true);
    expect(tx.stockMovement.count).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      lotId: "lot", type: "ADJUSTMENT", OR: [{ quantity: { lte: 0 } }, { locationId: { not: "location" } }],
    }) }));
    await expect(fixture("NaN").check(lot("3", "0"))).resolves.toBe(true);
    await expect(fixture("0").check(lot("NaN", "0"))).resolves.toBe(true);
  });
});
