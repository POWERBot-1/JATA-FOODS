import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { releaseStockReservation, reserveSupplierOrJataStock } from "./stock-reservations";

// Synthetic-only service tests: these do not supply production buyer authority,
// validate order-line entitlement or establish a complete reservation lifecycle.
const ciUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === ciUrl;
const db = createDbClient();
const stamp = randomUUID().replaceAll("-", "");
const categoryId = `reservation_category_${stamp}`;
const productId = `reservation_product_${stamp}`;
const locationId = `reservation_location_${stamp}`;
const lotIds = ["replay", "race", "expiry", "consumed"].map(kind => `reservation_${kind}_${stamp}`);
const now = new Date();
const expiresAt = new Date(now.getTime() + 10 * 60_000);

type TransactionOptions = { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel };

// Both SERIALIZABLE transactions actually read the same lot before either may
// update it; the ensuing allocation and conflict are PostgreSQL operations.
function gateLotReads(afterRead: () => Promise<void>): PrismaClient {
  return {
    $transaction: <T>(run: (tx: Prisma.TransactionClient) => Promise<T>, options?: TransactionOptions) =>
      db.$transaction(tx => run(new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== "stockLot") return Reflect.get(target, key, receiver);
          return new Proxy(target.stockLot, {
            get(model, method, modelReceiver) {
              const original = Reflect.get(model, method, modelReceiver);
              if (method !== "findUnique") return original;
              return async (...args: unknown[]) => {
                const result = await Reflect.apply(original, model, args);
                await afterRead();
                return result;
              };
            },
          });
        },
      })), options),
  } as unknown as PrismaClient;
}

describe.skipIf(!enabled)("PostgreSQL stock reservation integrity", () => {
  beforeAll(async () => {
    await db.productCategory.create({ data: { id: categoryId, name: `Reservation category ${stamp}`, slug: `reservation-${stamp}` } });
    await db.product.create({ data: { id: productId, categoryId, sku: productId, name: "Synthetic stock",
      baseUnit: "kg", storageType: "AMBIENT", status: "ACTIVE" } });
    await db.inventoryLocation.create({ data: { id: locationId, name: "Synthetic stock location", locationType: "TEST", county: "TEST", isActive: true } });
    for (const id of lotIds) {
      await db.stockLot.create({ data: { id, productId, locationId, lotCode: id, stockOwnerType: "JATA",
        quantityReceived: "5", quantityAvailable: "5", status: "AVAILABLE", expiryAt: new Date(now.getTime() + 86_400_000) } });
    }
  });

  afterAll(async () => {
    await db.stockMovement.deleteMany({ where: { lotId: { in: lotIds } } });
    await db.stockReservation.deleteMany({ where: { lotId: { in: lotIds } } });
    await db.stockLot.deleteMany({ where: { id: { in: lotIds } } });
    await db.product.deleteMany({ where: { id: productId } });
    await db.inventoryLocation.deleteMany({ where: { id: locationId } });
    await db.productCategory.deleteMany({ where: { id: categoryId } });
    await db.$disconnect();
  });

  it("replays an exact fractional reservation but rejects a different order-line association", async () => {
    const input = { lotId: lotIds[0], quantityMilli: 1001, idempotencyKey: `replay-${stamp}`,
      orderLineId: "synthetic-line-1", expiresAt, now };
    const created = await reserveSupplierOrJataStock(db, input);
    await expect(reserveSupplierOrJataStock(db, input)).resolves.toEqual(created);
    await expect(reserveSupplierOrJataStock(db, { ...input, orderLineId: "synthetic-line-2" })).rejects.toThrow();
    await expect(reserveSupplierOrJataStock(db, { ...input, orderLineId: undefined })).rejects.toThrow();
    const lot = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[0] }, select: { quantityAvailable: true, quantityReserved: true } });
    expect(lot.quantityAvailable.toString()).toBe("3.999");
    expect(lot.quantityReserved.toString()).toBe("1.001");
    expect(await db.stockReservation.count({ where: { lotId: lotIds[0] } })).toBe(1);
    expect(await db.stockMovement.count({ where: { lotId: lotIds[0], type: "RESERVATION" } })).toBe(1);
  });

  it("does not allocate the same stock to two competing reservations", async () => {
    let arrivals = 0;
    let open!: () => void;
    const bothRead = new Promise<void>(resolve => { open = resolve; });
    const gatedDb = gateLotReads(async () => { if (++arrivals === 2) open(); await bothRead; });
    const results = await Promise.allSettled([1, 2].map(index => reserveSupplierOrJataStock(gatedDb, {
      lotId: lotIds[1], quantityMilli: 4000, idempotencyKey: `race-${index}-${stamp}`, expiresAt, now,
    })));
    expect(arrivals).toBeGreaterThanOrEqual(2);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    const lot = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[1] }, select: { quantityAvailable: true, quantityReserved: true } });
    expect(lot.quantityAvailable.toString()).toBe("1");
    expect(lot.quantityReserved.toString()).toBe("4");
    expect(await db.stockReservation.count({ where: { lotId: lotIds[1] } })).toBe(1);
    expect(await db.stockMovement.count({ where: { lotId: lotIds[1], type: "RESERVATION" } })).toBe(1);
  }, 15_000);

  it("restores an expired reservation once and rejects a consumed reservation", async () => {
    const expired = await reserveSupplierOrJataStock(db, { lotId: lotIds[2], quantityMilli: 2000,
      idempotencyKey: `expiry-${stamp}`, expiresAt, now });
    const afterExpiry = new Date(expiresAt.getTime() + 1);
    const released = await releaseStockReservation(db, { reservationId: expired.reservationId, now: afterExpiry });
    expect(released.status).toBe("EXPIRED");
    await expect(releaseStockReservation(db, { reservationId: expired.reservationId, now: afterExpiry })).resolves.toEqual(released);
    const lot = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[2] }, select: { quantityAvailable: true, quantityReserved: true } });
    expect(lot.quantityAvailable.toString()).toBe("5");
    expect(lot.quantityReserved.toString()).toBe("0");
    expect(await db.stockMovement.count({ where: { lotId: lotIds[2], type: "RELEASE" } })).toBe(1);

    const consumed = await reserveSupplierOrJataStock(db, { lotId: lotIds[3], quantityMilli: 1000,
      idempotencyKey: `consumed-${stamp}`, expiresAt, now });
    // The service has no consumption path; simulate this terminal status only to
    // ensure release never falsely reports it as RELEASED or changes balances.
    await db.stockReservation.update({ where: { id: consumed.reservationId }, data: { status: "CONSUMED", consumedAt: now } });
    await expect(releaseStockReservation(db, { reservationId: consumed.reservationId, now })).rejects.toThrow();
    expect(await db.stockMovement.count({ where: { lotId: lotIds[3], type: "RELEASE" } })).toBe(0);
  });
});
