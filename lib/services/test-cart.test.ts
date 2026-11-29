import { Client } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { changeTestCart, readTestCart, TestCartRejected } from "./test-cart";
const saved = { ...process.env };
const names = ["NODE_ENV", "JATA_FOODS_ENV", "JATA_FOODS_INTEGRATION", "ENABLE_DISPOSABLE_TEST_CART", "DATABASE_URL", "TEST_CART_DATABASE_URL"];
afterEach(() => { vi.restoreAllMocks(); for (const n of names) { if (saved[n] === undefined) delete process.env[n]; else Object.assign(process.env, { [n]: saved[n] }); } });
it("rejects production, misconfigured URLs and injected clients before any connection", async () => {
  const connect = vi.spyOn(Client.prototype, "connect");
  const ctx = { cartId: `cart_${"a".repeat(32)}`, token: "b".repeat(64) };
  Object.assign(process.env, { NODE_ENV: "test", JATA_FOODS_ENV: "test", JATA_FOODS_INTEGRATION: "1", ENABLE_DISPOSABLE_TEST_CART: "true", DATABASE_URL: "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public", TEST_CART_DATABASE_URL: "postgresql://cart_ci:cart_ci@127.0.0.1:5434/jata_cart_test" });
  await expect(readTestCart({ ...ctx, db: {} } as typeof ctx)).rejects.toBeInstanceOf(TestCartRejected);
  await expect(changeTestCart(ctx, { action: "CHECK", expectedVersion: 0, key: "a".repeat(32), total: 1 } as never)).rejects.toBeInstanceOf(TestCartRejected);
  Object.assign(process.env, { NODE_ENV: "production" }); await expect(readTestCart(ctx)).rejects.toBeInstanceOf(TestCartRejected);
  Object.assign(process.env, { NODE_ENV: "development" }); await expect(readTestCart(ctx)).rejects.toBeInstanceOf(TestCartRejected);
  Object.assign(process.env, { NODE_ENV: "test", TEST_CART_DATABASE_URL: "postgresql://live.invalid/app" }); await expect(readTestCart(ctx)).rejects.toBeInstanceOf(TestCartRejected);
  expect(connect).not.toHaveBeenCalled();
});
