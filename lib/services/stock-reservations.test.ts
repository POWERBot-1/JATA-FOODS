import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { reserveSupplierOrJataStock, releaseStockReservation } from "./stock-reservations";

const now = new Date("2026-11-30T12:00:00.000Z");

function setup() {
  const tx = {
    stockReservation: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "res1" }), update: vi.fn() },
    stockLot: {
      findUnique: vi.fn().mockResolvedValue({ id: "lot1", locationId: "loc1", status: "AVAILABLE", stockOwnerType: "SUPPLIER",
        quantityAvailable: new Prisma.Decimal("5"), quantityReserved: new Prisma.Decimal("0"), expiryAt: new Date(now.getTime() + 86_400_000) }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }), update: vi.fn(),
    },
    stockMovement: { create: vi.fn() },
  };
  const db = { $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)) };
  return { db, tx };
}

const input = { lotId: "lot1", quantityMilli: 2000, idempotencyKey: "checkout-1", expiresAt: new Date(now.getTime() + 60_000), now };

describe("stock reservation", () => {
  it("reserves with idempotency and records movement", async () => {
    const { db, tx } = setup();
    await expect(reserveSupplierOrJataStock(db as never, input)).resolves.toEqual({ reservationId: "res1", status: "ACTIVE", quantityMilli: 2000 });
    expect(tx.stockLot.updateMany).toHaveBeenCalledOnce();
    expect(tx.stockReservation.create).toHaveBeenCalledOnce();
    expect(tx.stockMovement.create).toHaveBeenCalledOnce();
  });

  it("rejects expiry beyond thirty minutes and an invalid current time", async () => {
    const { db, tx } = setup();
    await expect(reserveSupplierOrJataStock(db as never, { ...input, expiresAt: new Date(now.getTime() + 3_600_000) })).rejects.toThrow();
    await expect(reserveSupplierOrJataStock(db as never, { ...input, now: new Date(NaN) })).rejects.toThrow();
    expect(tx.stockLot.updateMany).not.toHaveBeenCalled();
  });

  it("replays the same fractional quantity and order line without a second allocation", async () => {
    const { db, tx } = setup();
    tx.stockReservation.findUnique.mockResolvedValue({ id: "res1", lotId: "lot1", orderLineId: "line1",
      quantity: new Prisma.Decimal("1.001"), status: "ACTIVE", expiresAt: input.expiresAt });
    await expect(reserveSupplierOrJataStock(db as never, { ...input, quantityMilli: 1001, orderLineId: "line1" }))
      .resolves.toEqual({ reservationId: "res1", status: "ACTIVE", quantityMilli: 1001 });
    expect(tx.stockLot.updateMany).not.toHaveBeenCalled();
    expect(tx.stockReservation.create).not.toHaveBeenCalled();
    expect(tx.stockMovement.create).not.toHaveBeenCalled();
  });

  it("rejects an idempotency key replayed for a different or omitted order line", async () => {
    const { db, tx } = setup();
    tx.stockReservation.findUnique.mockResolvedValue({ id: "res1", lotId: "lot1", orderLineId: "line1",
      quantity: new Prisma.Decimal("2"), status: "ACTIVE", expiresAt: input.expiresAt });
    for (const orderLineId of ["line2", undefined]) {
      await expect(reserveSupplierOrJataStock(db as never, { ...input, orderLineId })).rejects.toThrow();
    }
    expect(tx.stockLot.updateMany).not.toHaveBeenCalled();
    expect(tx.stockReservation.create).not.toHaveBeenCalled();
  });

  it("releases an active reservation", async () => {
    const { db, tx } = setup();
    tx.stockReservation.findUnique.mockResolvedValue({ id: "res1", lotId: "lot1", locationId: "loc1",
      quantity: new Prisma.Decimal("2"), status: "ACTIVE", expiresAt: input.expiresAt });
    tx.stockLot.findUnique.mockResolvedValue({ id: "lot1", quantityReserved: new Prisma.Decimal("2"),
      quantityAvailable: new Prisma.Decimal("3"), status: "AVAILABLE" });
    await expect(releaseStockReservation(db as never, { reservationId: "res1", now }))
      .resolves.toEqual({ reservationId: "res1", status: "RELEASED", quantityMilli: 2000 });
    expect(tx.stockReservation.update).toHaveBeenCalledOnce();
    expect(tx.stockMovement.create).toHaveBeenCalledOnce();
  });

  it("replays released and expired states without reporting a consumed reservation as released", async () => {
    const { db, tx } = setup();
    for (const status of ["RELEASED", "EXPIRED", "CONSUMED"] as const) {
      tx.stockReservation.findUnique.mockResolvedValue({ id: "res1", lotId: "lot1", locationId: "loc1",
        quantity: new Prisma.Decimal("2"), status, expiresAt: input.expiresAt });
      const result = releaseStockReservation(db as never, { reservationId: "res1", now });
      if (status === "CONSUMED") await expect(result).rejects.toThrow();
      else await expect(result).resolves.toEqual({ reservationId: "res1", status, quantityMilli: 2000 });
    }
    expect(tx.stockLot.update).not.toHaveBeenCalled();
    expect(tx.stockMovement.create).not.toHaveBeenCalled();
  });
});
