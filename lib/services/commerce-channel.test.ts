import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import {
  CommerceChannelError,
  requireChannelCapability,
  requireWebsiteStepUp,
  resolveWebsiteCommerceActor,
  resolveWhatsAppCommerceActor,
  sharedCommerceChannelPolicy,
  type CommerceActor,
} from "./commerce-channel";
import { parseWhatsAppCommerceCommand } from "./whatsapp-shared-commerce";

const saved = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

const context = {
  sessionId: "session-1", principalId: "principal-1", principalKind: "CUSTOMER" as const,
  principalStatus: "ACTIVE" as const, principalVersion: 1,
  tenantId: "tenant-1", tenantStatus: "ACTIVE" as const, tenantVersion: 1,
  membershipId: "membership-1", membershipTenantId: "tenant-1",
  membershipPrincipalId: "principal-1", membershipStatus: "ACTIVE" as const,
  membershipRole: "BUYER_BUYER" as const, membershipVersion: 1,
  capabilities: ["CATALOGUE_READ", "CART_READ", "ORDER_READ"], membershipExpiresAt: null,
};
const actor: CommerceActor = {
  channel: "WHATSAPP", principalId: "principal-1", tenantId: "tenant-1",
  membershipId: "membership-1", buyerId: "buyer-1", context,
  websiteSessionToken: null, whatsappSenderE164: "+254700000001", steppedUp: false,
};

describe("shared commerce channel policy", () => {
  it("is default-off; WhatsApp may only submit orders and only behind the second flag", () => {
    expect(sharedCommerceChannelPolicy.defaultEnabled).toBe(false);
    expect(sharedCommerceChannelPolicy.whatsappMutationCapabilities).toEqual(["ORDER_SUBMIT"]);
    const submit = { ...actor, context: { ...context, capabilities: ["ORDER_SUBMIT"] } };
    delete process.env.WHATSAPP_ORDER_SUBMISSION_ENABLED;
    expect(() => requireChannelCapability(submit, "ORDER_SUBMIT")).toThrow(CommerceChannelError);
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    process.env.WHATSAPP_ORDER_SUBMISSION_ENABLED = "true";
    expect(() => requireChannelCapability(submit, "ORDER_SUBMIT")).not.toThrow();
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "false";
    expect(() => requireChannelCapability(submit, "ORDER_SUBMIT")).toThrow(CommerceChannelError);
    delete process.env.WHATSAPP_ORDER_SUBMISSION_ENABLED;
    for (const capability of ["CART_CHANGE", "QUOTE_REQUEST", "SITE_MANAGE", "PURCHASE_APPROVE", "BUYER_MEMBER_MANAGE"] as const) {
      expect(() => requireChannelCapability({ ...actor, context: { ...context, capabilities: [capability] } }, capability))
        .toThrow(CommerceChannelError);
    }
  });

  it("permits read-only WhatsApp capabilities only when the locked membership grants them", () => {
    for (const capability of ["CATALOGUE_READ", "CART_READ", "ORDER_READ"] as const) {
      expect(() => requireChannelCapability(actor, capability)).not.toThrow();
    }
    expect(() => requireChannelCapability({ ...actor, context: { ...context, capabilities: [] } }, "CART_READ"))
      .toThrow(CommerceChannelError);
  });

  it("requires the website secure-session bridge for step-up", () => {
    expect(() => requireWebsiteStepUp(actor)).toThrow(CommerceChannelError);
    expect(() => requireWebsiteStepUp({ ...actor, channel: "WEBSITE", websiteSessionToken: "opaque", steppedUp: true })).not.toThrow();
  });

  it("fails closed before querying when the shared channel flag is absent", async () => {
    delete process.env.SHARED_COMMERCE_CHANNELS_ENABLED;
    const db = { commerceWhatsAppIdentity: { findUnique: vi.fn() } } as unknown as PrismaClient;
    await expect(resolveWhatsAppCommerceActor(db, { senderE164: "+254700000001", capability: "CART_READ" }))
      .rejects.toMatchObject({ code: "CHANNEL_DISABLED" });
    expect(db.commerceWhatsAppIdentity.findUnique).not.toHaveBeenCalled();
    await expect(resolveWebsiteCommerceActor(db, { sessionToken: "x".repeat(43), tenantId: "tenant-1", capability: "CART_READ" }))
      .rejects.toMatchObject({ code: "CHANNEL_DISABLED" });
  });

  it("does not treat a buyer contact or phone match as authority", async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    const db = {
      commerceWhatsAppIdentity: { findUnique: vi.fn().mockResolvedValue(null) },
      buyerContact: { findMany: vi.fn().mockResolvedValue([{ id: "contact", buyerId: "buyer" }]) },
    } as unknown as PrismaClient;
    await expect(resolveWhatsAppCommerceActor(db, { senderE164: "+254700000001", capability: "CART_READ" }))
      .rejects.toMatchObject({ code: "WHATSAPP_NOT_LINKED" });
  });

  it("rejects revoked WhatsApp links", async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    const db = {
      commerceWhatsAppIdentity: { findUnique: vi.fn().mockResolvedValue({ principalId: "p", revokedAt: new Date() }) },
    } as unknown as PrismaClient;
    await expect(resolveWhatsAppCommerceActor(db, { senderE164: "+254700000001", capability: "CART_READ" }))
      .rejects.toMatchObject({ code: "WHATSAPP_LINK_REVOKED" });
  });
});

describe("WhatsApp command parsing", () => {
  it("parses only bounded deterministic read commands", () => {
    expect(parseWhatsAppCommerceCommand("CATALOG tomatoes")).toEqual({ type: "CATALOG", query: "tomatoes" });
    expect(parseWhatsAppCommerceCommand("CART")).toEqual({ type: "CART" });
    expect(parseWhatsAppCommerceCommand("ORDERS")).toEqual({ type: "ORDERS", orderNumber: null });
    expect(parseWhatsAppCommerceCommand("ORDER JSO-ABC123")).toEqual({ type: "ORDERS", orderNumber: "JSO-ABC123" });
  });

  it("never parses mutations as executable commands", () => {
    for (const text of ["ADD SKU-1 2", "SITES", "QUOTE", "ACCEPT JQ-123 1"]) {
      expect(parseWhatsAppCommerceCommand(text)).toEqual({ type: "STEP_UP_REQUIRED", command: expect.any(String) });
    }
    expect(parseWhatsAppCommerceCommand("please add 2kg tomatoes")).toEqual({ type: "UNSUPPORTED" });
  });
});

describe("WhatsApp order command parser", () => {
  it("parses only deterministic CHECKOUT / CONFIRM forms", () => {
    expect(parseWhatsAppCommerceCommand("checkout")).toEqual({ type: "CHECKOUT", siteNumber: null });
    expect(parseWhatsAppCommerceCommand("CHECKOUT 2")).toEqual({ type: "CHECKOUT", siteNumber: 2 });
    expect(parseWhatsAppCommerceCommand("confirm 1 abcdef12")).toEqual({ type: "CONFIRM", siteNumber: 1, code: "ABCDEF12" });
    expect(parseWhatsAppCommerceCommand("CONFIRM ABCDEF12")).toEqual({ type: "CONFIRM", siteNumber: null, code: "ABCDEF12" });
  });

  it("never reads price, total, buyer, tenant, product or role from message text", () => {
    for (const text of ["CONFIRM 1 ABCDEF12 TOTAL 1", "CONFIRM 1 ABCDEF12 PRICE=1", "CHECKOUT 1 BUYER x", "CHECKOUT total=1",
      "CONFIRM 1 ABCDEF12 ROLE ADMIN", "CONFIRM 1 ABCDEF1", "CONFIRM 100 ABCDEF12", "ORDER SUBMIT 1", "APPROVE JAT-W-1234", "DISPATCH X", "RESERVE X"]) {
      expect(parseWhatsAppCommerceCommand(text).type, text).toBe("UNSUPPORTED");
    }
  });
});
