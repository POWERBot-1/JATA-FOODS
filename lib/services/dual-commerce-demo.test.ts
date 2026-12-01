import { afterEach, describe, expect, it } from "vitest";
import { confirmSyntheticWebsite, previewSyntheticWhatsAppCatalogue, runSyntheticWebsiteTool, SyntheticCommerceRejected } from "./dual-commerce-demo.test-support";

const names = ["NODE_ENV", "JATA_FOODS_ENV", "JATA_FOODS_INTEGRATION", "ENABLE_DUAL_COMMERCE_DEMO", "DATABASE_URL"] as const;
const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
afterEach(() => { for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else Object.assign(process.env, { [name]: saved[name] }); } });
const valid = { NODE_ENV: "test", JATA_FOODS_ENV: "test", JATA_FOODS_INTEGRATION: "1", ENABLE_DUAL_COMMERCE_DEMO: "true",
  DATABASE_URL: "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public" };
const context = { token: "a".repeat(64), cartId: `syn_cart_${"b".repeat(32)}` };

describe("synthetic commerce isolation gate", () => {
  it("refuses every incomplete, production-like or differently targeted environment before opening a connection", async () => {
    for (const patch of [
      { NODE_ENV: "production" }, { JATA_FOODS_ENV: "production" }, { JATA_FOODS_INTEGRATION: "0" },
      { ENABLE_DUAL_COMMERCE_DEMO: "false" }, { DATABASE_URL: "postgresql://elsewhere.invalid/production" },
    ]) {
      Object.assign(process.env, valid, patch);
      await expect(runSyntheticWebsiteTool(context, { name: "read_cart", arguments: {} })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
      await expect(previewSyntheticWhatsAppCatalogue(context, "tomatoes")).rejects.toBeInstanceOf(SyntheticCommerceRejected);
      await expect(confirmSyntheticWebsite(context, { confirmationToken: "c".repeat(64), idempotencyKey: "d".repeat(32), explicitCustomerConfirmation: true }))
        .rejects.toBeInstanceOf(SyntheticCommerceRejected);
    }
  });

  it("refuses privileged model tools and malformed contexts without connecting", async () => {
    Object.assign(process.env, valid);
    await expect(runSyntheticWebsiteTool(context, { name: "confirm_checkout", arguments: {} })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await expect(runSyntheticWebsiteTool({ ...context, cartId: "real-cart" }, { name: "read_cart", arguments: {} })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
  });
});
