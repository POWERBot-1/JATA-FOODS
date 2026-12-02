import { describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
const buyerAuthorizationMocks = vi.hoisted(() => ({ lock: vi.fn() }));
vi.mock("./buyer-authorization-transaction", () => ({ lockBuyerAuthorization: buyerAuthorizationMocks.lock }));

import { listBuyerMarketplaceProducts, listMarketplaceCategories, listMarketplaceProducts } from "./marketplace-catalogue";

const now = new Date("2026-11-28T12:00:00.000Z");

function decimal(value: string) {
  return { toString: () => value };
}

function productRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "product-1",
    sku: "JATA-CHICKEN-001",
    name: "Whole chicken",
    description: "Fresh whole chicken",
    category: { name: "Poultry", slug: "poultry" },
    baseUnit: "kg",
    packDescription: "1.2–1.5 kg bird",
    storageType: "CHILLED",
    requiresColdChain: true,
    prices: [
      { buyerId: null, unitPrice: decimal("650.00"), currency: "KES", minimumQty: decimal("1"), validFrom: new Date("2026-11-01T00:00:00.000Z") },
      { buyerId: "buyer-1", unitPrice: decimal("610.00"), currency: "KES", minimumQty: decimal("5"), validFrom: new Date("2026-11-10T00:00:00.000Z") },
    ],
    supplierOffers: [{
      minimumOrderQty: decimal("10"),
      leadTimeHours: 8,
      supplier: { tradingName: "Verified Poultry Co.", legalName: "Verified Poultry Limited", county: "Machakos", locality: "Athi River" },
    }],
    stockLots: [{ id: "lot-1" }],
    ...overrides,
  };
}

function databaseReturning(rows: unknown[]) {
  const findMany = vi.fn().mockResolvedValue(rows);
  return { db: { product: { findMany } } as unknown as PrismaClient, findMany };
}

describe("marketplace catalogue read service", () => {
  it("lists only categories backed by currently publishable public listings", async () => {
    const findMany = vi.fn().mockResolvedValue([{ name: "Poultry", slug: "poultry" }]);
    const db = { productCategory: { findMany } } as unknown as PrismaClient;
    await expect(listMarketplaceCategories(db, now)).resolves.toEqual([{ name: "Poultry", slug: "poultry" }]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        products: expect.objectContaining({
          some: expect.objectContaining({
            status: "ACTIVE",
            prices: expect.objectContaining({
              some: expect.objectContaining({
                isActive: true,
                AND: expect.arrayContaining([expect.objectContaining({ buyerId: null })]),
              }),
            }),
            OR: expect.arrayContaining([
              expect.objectContaining({ supplierOffers: expect.any(Object) }),
              expect.objectContaining({ stockLots: expect.any(Object) }),
            ]),
          }),
        }),
      }),
      select: { name: true, slug: true },
      orderBy: { name: "asc" },
    }));
  });

  it("rejects an invalid category-list timestamp before querying", async () => {
    const findMany = vi.fn();
    const db = { productCategory: { findMany } } as unknown as PrismaClient;
    await expect(listMarketplaceCategories(db, new Date(Number.NaN))).rejects.toThrow("Invalid catalogue timestamp");
    expect(findMany).not.toHaveBeenCalled();
  });

  it("returns only standard price even if a database adapter returns a buyer-specific row", async () => {
    const { db, findMany } = databaseReturning([productRow()]);
    const result = await listMarketplaceProducts(db, { now });

    expect(result.items).toHaveLength(1);
    expect(result.items[0].price).toEqual({
      unitPrice: "650.00",
      currency: "KES",
      minimumQty: "1",
    });
    expect(result.items[0].fulfilmentSources).toEqual([
      { type: "JATA_STOCK" },
      {
        type: "APPROVED_SUPPLIER",
        supplierName: "Verified Poultry Co.",
        county: "Machakos",
        locality: "Athi River",
        minimumOrderQty: "10",
        leadTimeHours: 8,
      },
    ]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: "ACTIVE" }),
      take: 21,
    }));
    expect(JSON.stringify(result)).not.toContain("unitCost");
    expect(JSON.stringify(result)).not.toContain("phoneE164");
  });

  it("denies caller-supplied buyer scope before querying, even if the ID is empty", async () => {
    const { db, findMany } = databaseReturning([]);
    for (const buyerId of ["buyer-1", "buyer-2", ""]) {
      await expect(listMarketplaceProducts(db, { buyerId, now })).rejects.toThrow("Buyer-scoped catalogue is unavailable");
    }
    expect(findMany).not.toHaveBeenCalled();
  });

  it("uses the standard published price when no buyer scope is supplied", async () => {
    const row = productRow({
      prices: [productRow().prices[0]],
      supplierOffers: [],
      stockLots: [{ id: "lot-1" }],
    });
    const { db } = databaseReturning([row]);
    const result = await listMarketplaceProducts(db, { now });
    expect(result.items[0].price.unitPrice).toBe("650.00");
    expect(result.items[0].fulfilmentSources).toEqual([{ type: "JATA_STOCK" }]);
  });

  it("limits page size and rejects invalid input before querying", async () => {
    const { db, findMany } = databaseReturning([]);
    await expect(listMarketplaceProducts(db, { pageSize: 41, now })).rejects.toThrow("Invalid catalogue page size");
    await expect(listMarketplaceProducts(db, { search: "x".repeat(101), now })).rejects.toThrow("Search query is too long");
    expect(findMany).not.toHaveBeenCalled();
  });

  it("reports whether another page exists", async () => {
    const { db } = databaseReturning([productRow(), productRow({ id: "product-2", sku: "JATA-CHICKEN-002" })]);
    const result = await listMarketplaceProducts(db, { pageSize: 1, now });
    expect(result.items).toHaveLength(1);
    expect(result.hasMore).toBe(true);
  });

  it("limits detail queries to one valid product and excludes inactive-location and expired lots", async () => {
    const { db, findMany } = databaseReturning([productRow()]);
    await listMarketplaceProducts(db, { productId: "product-1", pageSize: 1, now });
    const query = findMany.mock.calls[0][0];
    expect(query.where.id).toBe("product-1");
    expect(query.where.OR[1].stockLots.some).toEqual({ stockOwnerType: "JATA", status: "AVAILABLE", quantityAvailable: { gt: 0 },
      location: { isActive: true }, OR: [{ expiryAt: null }, { expiryAt: { gt: now } }] });
    expect(query.include.stockLots.where).toEqual(query.where.OR[1].stockLots.some);
    await expect(listMarketplaceProducts(db, { productId: "../private", now })).rejects.toThrow("Invalid product ID");
    expect(findMany).toHaveBeenCalledTimes(1);
  });

});


describe("authenticated buyer marketplace catalogue", () => {
  it("uses the authenticated tenant and prefers the buyer-specific KES price", async () => {
    buyerAuthorizationMocks.lock.mockResolvedValueOnce({
      tenant: { id: "tenant-1", buyerId: "buyer-1" },
      checkedAt: now,
    });
    const findMany = vi.fn().mockResolvedValue([productRow()]);
    const db = {
      $transaction: (callback: (tx: unknown) => unknown) => callback({ product: { findMany } }),
    } as unknown as PrismaClient;
    const result = await listBuyerMarketplaceProducts(db, {
      tenantId: "tenant-1", sessionToken: "opaque-session-token",
    });
    expect(buyerAuthorizationMocks.lock).toHaveBeenCalledWith(
      expect.anything(), "opaque-session-token", "tenant-1", undefined, "CATALOGUE_READ",
    );
    expect(findMany.mock.calls[0][0].where.prices.some.OR).toEqual([
      { buyerId: "buyer-1" }, { buyerId: null },
    ]);
    expect(findMany.mock.calls[0][0].where.prices.some.currency).toBe("KES");
    expect(result.items[0].price).toEqual({
      unitPrice: "610.00", currency: "KES", minimumQty: "5",
    });
  });

  it("fails closed when the current buyer membership cannot be authorized", async () => {
    buyerAuthorizationMocks.lock.mockRejectedValueOnce(new Error("membership revoked"));
    const findMany = vi.fn();
    const db = {
      $transaction: (callback: (tx: unknown) => unknown) => callback({ product: { findMany } }),
    } as unknown as PrismaClient;
    await expect(listBuyerMarketplaceProducts(db, {
      tenantId: "tenant-1", sessionToken: "opaque-session-token",
    })).rejects.toThrow("membership revoked");
    expect(findMany).not.toHaveBeenCalled();
  });
});
