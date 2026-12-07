import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ lock: vi.fn(), assertFresh: vi.fn() }));
vi.mock("@/lib/services/buyer-authorization-transaction", () => ({
  lockBuyerAuthorization: mocks.lock,
  assertBuyerAuthorizationFresh: mocks.assertFresh,
}));

import { getBuyerOrders, BuyerOrderAccessError } from "./customer-buyer-orders";

const now = new Date("2026-12-02T12:00:00.000Z");
const order = {
  orderNumber: "JCO-1001", status: "DISPATCHED", currency: "KES",
  subtotal: { toFixed: () => "1000.00" }, deliveryFee: { toFixed: () => "50.00" },
  discountTotal: { toFixed: () => "0.00" }, total: { toFixed: () => "1050.00" },
  confirmedAt: new Date("2026-12-01T12:00:00.000Z"),
  createdAt: new Date("2026-12-01T11:00:00.000Z"), updatedAt: now,
  lines: [{ productId: "product-1", quantity: { toString: () => "2.000" },
    unitPrice: { toFixed: () => "500.00" }, lineTotal: { toFixed: () => "1000.00" },
    fulfilmentMode: "JATA_STOCK", product: { name: "Example food", sku: "SKU-1", baseUnit: "kg" } }],
  deliveries: [{ status: "IN_TRANSIT", trackingReference: "TRACK-1", dispatchedAt: now }],
};

function mockDb() {
  const tx = { customerOrder: { findMany: vi.fn().mockResolvedValue([order]), findFirst: vi.fn().mockResolvedValue(order) } };
  const db = { $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)) };
  return { db, tx };
}

describe("buyer order history service", () => {
  it("locks the authenticated buyer organization before reading orders and returns tracking data", async () => {
    const { db, tx } = mockDb();
    mocks.lock.mockResolvedValue({ tenant: { id: "tenant-1", buyerId: "buyer-1" } });
    mocks.assertFresh.mockResolvedValue(now);
    const result = await getBuyerOrders(db as never, "opaque-session", "tenant-1");
    expect(mocks.lock).toHaveBeenCalledWith(expect.any(Object), "opaque-session", "tenant-1", undefined, "ORDER_READ");
    expect(tx.customerOrder.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { buyerId: "buyer-1" } }));
    expect(result).toMatchObject([{ orderNumber: "JCO-1001", total: "1050.00", deliveries: [{ status: "IN_TRANSIT", trackingReference: "TRACK-1" }] }]);
    expect(JSON.stringify(result)).not.toContain("buyer-1");
    expect(mocks.assertFresh).toHaveBeenCalledOnce();
  });

  it("uses the same buyer scope when looking up one order and rejects malformed numbers", async () => {
    const { db, tx } = mockDb();
    mocks.lock.mockResolvedValue({ tenant: { id: "tenant-2", buyerId: "buyer-2" } });
    mocks.assertFresh.mockResolvedValue(now);
    await expect(getBuyerOrders(db as never, "opaque-session", "tenant-2", "JCO-1001"))
      .resolves.toMatchObject({ orderNumber: "JCO-1001" });
    expect(tx.customerOrder.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { buyerId: "buyer-2", orderNumber: "JCO-1001" },
    }));
    await expect(getBuyerOrders(db as never, "opaque-session", "tenant-2", "../../other-buyer"))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("fails closed for a missing tenant scope", async () => {
    const { db } = mockDb();
    await expect(getBuyerOrders(db as never, "opaque-session", ""))
      .rejects.toBeInstanceOf(BuyerOrderAccessError);
    expect(mocks.lock).not.toHaveBeenCalled();
  });
});
