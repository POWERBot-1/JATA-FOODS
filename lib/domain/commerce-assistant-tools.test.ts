import { describe, expect, it } from "vitest";
import { parseCommerceAssistantTool } from "./commerce-assistant-tools";

describe("commerce assistant tool proposal validation", () => {
  it("parses bounded discovery and cart proposals without granting authority", () => {
    expect(parseCommerceAssistantTool({ name: "search_products", arguments: { query: "  tomatoes for a kitchen  " } }))
      .toEqual({ name: "search_products", arguments: { query: "tomatoes for a kitchen" } });
    expect(parseCommerceAssistantTool({ name: "compare_products", arguments: { productIds: ["product-a", "product-b"] } }))
      .toEqual({ name: "compare_products", arguments: { productIds: ["product-a", "product-b"] } });
    expect(parseCommerceAssistantTool({ name: "set_cart_item", arguments: { productId: "product-a", quantity: 2, expectedVersion: 0 } }))
      .toEqual({ name: "set_cart_item", arguments: { productId: "product-a", quantity: 2, expectedVersion: 0 } });
    expect(parseCommerceAssistantTool({ name: "read_cart", arguments: {} })).not.toBeNull();
  });

  it("never accepts a model-selected customer confirmation, payment or discount tool", () => {
    for (const name of ["confirm_checkout", "place_order", "mark_paid", "refund_payment", "apply_discount", "change_tenant", "grant_role"]) {
      expect(parseCommerceAssistantTool({ name, arguments: {} })).toBeNull();
    }
  });

  it("rejects forged authority, prices, fees and unrelated fields", () => {
    for (const argument of [
      { productId: "product-a", quantity: 1, expectedVersion: 0, buyerId: "buyer-b" },
      { productId: "product-a", quantity: 1, expectedVersion: 0, price: 1 },
      { productId: "product-a", quantity: 1, expectedVersion: 0, discount: 100 },
      { productId: "product-a", quantity: 1, expectedVersion: 0, tenantId: "tenant-b" },
    ]) expect(parseCommerceAssistantTool({ name: "set_cart_item", arguments: argument })).toBeNull();
    expect(parseCommerceAssistantTool({ name: "read_cart", arguments: {}, role: "OWNER" })).toBeNull();
    expect(parseCommerceAssistantTool({ name: "prepare_checkout", arguments: { expectedVersion: 0, customerConfirmed: true } })).toBeNull();
  });

  it("rejects invalid or excessive values and malformed objects", () => {
    for (const query of ["", "x".repeat(101), "hello\nworld"]) {
      expect(parseCommerceAssistantTool({ name: "search_products", arguments: { query } })).toBeNull();
    }
    expect(parseCommerceAssistantTool({ name: "compare_products", arguments: { productIds: ["same", "same"] } })).toBeNull();
    expect(parseCommerceAssistantTool({ name: "compare_products", arguments: { productIds: Array(5).fill("x") } })).toBeNull();
    for (const quantity of [-1, 1.5, 1001, Number.MAX_SAFE_INTEGER]) {
      expect(parseCommerceAssistantTool({ name: "set_cart_item", arguments: { productId: "p", quantity, expectedVersion: 0 } })).toBeNull();
    }
    expect(parseCommerceAssistantTool({ name: "lookup_order", arguments: { orderId: "../other" } })).toBeNull();
    expect(parseCommerceAssistantTool(Object.create({ name: "read_cart", arguments: {} }))).toBeNull();
    expect(parseCommerceAssistantTool(null)).toBeNull();
  });
});
