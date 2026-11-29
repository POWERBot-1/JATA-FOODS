import { Client } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { BuyerIdentityLabDenied, probeBuyerIdentityLab } from "./buyer-identity-lab.test-support";
const saved = { ...process.env }, names = ["NODE_ENV", "JATA_FOODS_ENV", "JATA_FOODS_INTEGRATION", "ENABLE_BUYER_IDENTITY_LAB", "DATABASE_URL", "TEST_CART_DATABASE_URL", "BUYER_IDENTITY_LAB_DATABASE_URL"];
afterEach(() => { vi.restoreAllMocks(); for (const n of names) { if (saved[n] === undefined) delete process.env[n]; else Object.assign(process.env, { [n]: saved[n] }); } });
it("rejects forged identities, client injection and non-test targets before connecting", async () => {
  const connect = vi.spyOn(Client.prototype, "connect");
  Object.assign(process.env, { NODE_ENV: "test", JATA_FOODS_ENV: "test", JATA_FOODS_INTEGRATION: "1", ENABLE_BUYER_IDENTITY_LAB: "true", DATABASE_URL: "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public", TEST_CART_DATABASE_URL: "postgresql://cart_ci:cart_ci@127.0.0.1:5434/jata_cart_test", BUYER_IDENTITY_LAB_DATABASE_URL: "postgresql://buyer_identity_lab_runtime:buyer_identity_ci@127.0.0.1:5434/jata_cart_test" });
  const request = { token: "a".repeat(64), key: "b".repeat(32), expectedVersion: 0 };
  await expect(probeBuyerIdentityLab({ ...request, principalId: "victim" } as typeof request)).rejects.toBeInstanceOf(BuyerIdentityLabDenied);
  await expect(probeBuyerIdentityLab({ ...request, tenantId: "victim", db: {} } as typeof request)).rejects.toBeInstanceOf(BuyerIdentityLabDenied);
  Object.assign(process.env, { NODE_ENV: "production" }); await expect(probeBuyerIdentityLab(request)).rejects.toBeInstanceOf(BuyerIdentityLabDenied);
  Object.assign(process.env, { NODE_ENV: "test", BUYER_IDENTITY_LAB_DATABASE_URL: "postgresql://live.invalid/db" }); await expect(probeBuyerIdentityLab(request)).rejects.toBeInstanceOf(BuyerIdentityLabDenied);
  expect(connect).not.toHaveBeenCalled();
});
