import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { recordStockDecrease, StockAdjustmentRejectedError } from "./stock-adjustments";
import { lockStaffAuthorization, assertStaffAuthorizationFresh } from "./staff-authorization-transaction";
vi.mock("./staff-authorization-transaction", () => ({ lockStaffAuthorization: vi.fn(), assertStaffAuthorizationFresh: vi.fn() }));
const now = new Date("2026-11-30T12:00:00.000Z");
const authorization = { sessionToken: "valid", sessionId: "session1", staffUserId: "staff1", staffVersion: 0 };
const base = { lotId: "lot1", quantityMilli: 2500, reason: "Damaged units", evidenceReference: "QA-DAMAGE-1",
  idempotencyKey: "stock_decrease_key_1", authorization };
function setup() {
  vi.mocked(lockStaffAuthorization).mockResolvedValue({ staffUserId: "staff1", checkedAt: now } as never);
  vi.mocked(assertStaffAuthorizationFresh).mockResolvedValue(now);
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: "lot1" }]),
    idempotencyRecord: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "claim1" }), update: vi.fn() },
    stockReservation: { findMany: vi.fn().mockResolvedValue([{
      id: "reservation1", quantity: new Prisma.Decimal(2), locationId: "loc1", tenantId: "tenant1", buyerId: "buyer1", principalId: "principal1",
      tenant: { buyerId: "buyer1" }, orderLine: { productId: "product1", fulfilmentMode: "JATA_STOCK", order: { buyerId: "buyer1" } },
      expiresAt: new Date(now.getTime() + 60_000),
    }]) },
    stockLot: { findUnique: vi.fn().mockResolvedValueOnce({ id: "lot1", productId: "product1", locationId: "loc1", status: "AVAILABLE",
      stockOwnerType: "JATA", quantityReceived: new Prisma.Decimal("12"), quantityAvailable: new Prisma.Decimal("10"),
      quantityReserved: new Prisma.Decimal("2") }).mockResolvedValueOnce({ quantityAvailable: new Prisma.Decimal("7.5") }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    stockMovement: { create: vi.fn().mockResolvedValue({ id: "movement1" }) },
    auditEvent: { create: vi.fn().mockResolvedValue({ id: "audit1" }) },
  };
  const db = { $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)) };
  return { db, tx };
}
describe("stock decrease adjustment", () => {
  it("decreases available stock and links its movement, audit and idempotency response", async () => {
    const { db, tx } = setup();
    await expect(recordStockDecrease(db as never, base)).resolves.toEqual({ lotId: "lot1", quantityRemainingMilli: 7500, replayed: false });
    expect(tx.stockMovement.create).toHaveBeenCalledOnce();
    expect(tx.auditEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      metadata: expect.objectContaining({ movementId: "movement1", idempotencyRecordId: "claim1" }),
    }) }));
    expect(tx.idempotencyRecord.update).toHaveBeenCalledWith(expect.objectContaining({ data: { response: expect.objectContaining({
      movementId: "movement1", auditId: "audit1", quantityRemainingMilli: 7500,
    }) } }));
  });
  it("rejects non-positive quantities and missing or malformed keys before starting a transaction", async () => {
    const { db, tx } = setup();
    for (const invalid of [{ quantityMilli: -1000 }, { idempotencyKey: "" }, { idempotencyKey: "short" },
      { idempotencyKey: "spaces are not permitted" }, { idempotencyKey: "a".repeat(129) },
      { idempotencyKey: undefined }, { lotId: 42 }, { reason: null }, { evidenceReference: null }]) {
      await expect(recordStockDecrease(db as never, { ...base, ...invalid } as never)).rejects.toBeInstanceOf(StockAdjustmentRejectedError);
    }
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(tx.stockLot.updateMany).not.toHaveBeenCalled();
  });
  it("blocks an unscoped reservation rather than decreasing a corrupted ledger", async () => {
    const { db, tx } = setup();
    const rows = await tx.stockReservation.findMany();
    tx.stockReservation.findMany.mockResolvedValue([{ ...rows[0], buyerId: null }]);
    await expect(recordStockDecrease(db as never, base)).rejects.toThrow("ledger does not reconcile");
    expect(tx.stockLot.updateMany).not.toHaveBeenCalled();
    expect(tx.auditEvent.create).not.toHaveBeenCalled();
  });
});
