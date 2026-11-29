import { Client } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { InventoryLabDenied, readInventoryLab } from "./inventory-boundary.test-support";
const saved = { ...process.env };
const names = ["NODE_ENV", "JATA_FOODS_ENV", "JATA_FOODS_INTEGRATION", "ENABLE_INVENTORY_BOUNDARY_LAB", "DATABASE_URL", "TEST_CART_DATABASE_URL", "INVENTORY_LAB_DATABASE_URL"];
afterEach(() => { vi.restoreAllMocks(); for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else Object.assign(process.env, { [name]: saved[name] }); } });
it("fails closed outside the exact disposable target, and rejects supplied scopes or clients", async () => {
  const connect = vi.spyOn(Client.prototype, "connect");
  Object.assign(process.env, { NODE_ENV: "test", JATA_FOODS_ENV: "test", JATA_FOODS_INTEGRATION: "1", ENABLE_INVENTORY_BOUNDARY_LAB: "true", DATABASE_URL: "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public", TEST_CART_DATABASE_URL: "postgresql://cart_ci:cart_ci@127.0.0.1:5434/jata_cart_test", INVENTORY_LAB_DATABASE_URL: "postgresql://inventory_lab_reader:inventory_lab_ci@127.0.0.1:5434/jata_cart_test" });
  const input = { token: "a".repeat(64), productId: `product_${"b".repeat(32)}` };
  await expect(readInventoryLab({ ...input, tenantId: "attacker" } as typeof input)).rejects.toBeInstanceOf(InventoryLabDenied);
  await expect(readInventoryLab({ ...input, db: {} } as typeof input)).rejects.toBeInstanceOf(InventoryLabDenied);
  Object.assign(process.env, { NODE_ENV: "production" });
  await expect(readInventoryLab(input)).rejects.toBeInstanceOf(InventoryLabDenied);
  Object.assign(process.env, { NODE_ENV: "test", INVENTORY_LAB_DATABASE_URL: "postgresql://live.invalid/db" });
  await expect(readInventoryLab(input)).rejects.toBeInstanceOf(InventoryLabDenied);
  expect(connect).not.toHaveBeenCalled();
});
