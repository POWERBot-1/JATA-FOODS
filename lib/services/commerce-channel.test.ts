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
  it("is default-off and never permits WhatsApp mutations", () => {
    expect(sharedCommerceChannelPolicy.defaultEnabled).toBe(false);
    expect(sharedCommerceChannelPolicy.whatsappMutationCapabilities).toEqual([]);
    for (const capability of ["CART_CHANGE", "QUOTE_REQUEST", "ORDER_SUBMIT", "SITE_MANAGE", "PURCHASE_APPROVE"] as const) {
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
      $queryRaw: vi.fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ transactionId: "123" }]),
      buyerContact: { findMany: vi.fn().mockResolvedValue([{ id: "contact", buyerId: "buyer" }]) },
    } as unknown as PrismaClient;
    await expect(resolveWhatsAppCommerceActor(db, { senderE164: "+254700000001", capability: "CART_READ" }))
      .rejects.toMatchObject({ code: "WHATSAPP_NOT_LINKED" });
  });

  it("fails closed on multiple eligible tenants before filtering by capability", async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    const findMany = vi.fn().mockResolvedValue([{ tenantId: "tenant-a" }, { tenantId: "tenant-b" }]);
    const db = {
      $queryRaw: vi.fn()
        .mockResolvedValueOnce([{ principalId: "p", revokedAt: null }])
        .mockResolvedValueOnce([{ transactionId: "123" }]),
      buyerMembership: { findMany },
    } as unknown as PrismaClient;
    await expect(resolveWhatsAppCommerceActor(db, { senderE164: "+254700000001", capability: "ORDER_READ" }))
      .rejects.toMatchObject({ code: "BUYER_AUTHORITY_UNAVAILABLE" });
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty("capabilities");
  });

  it("rejects revoked WhatsApp links", async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    const db = {
      $queryRaw: vi.fn()
        .mockResolvedValueOnce([{ principalId: "p", revokedAt: new Date() }])
        .mockResolvedValueOnce([{ transactionId: "123" }]),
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
    for (const text of ["ADD SKU-1 2", "SITES", "QUOTE", "ACCEPT JQ-123 1", "CHECKOUT"]) {
      expect(parseWhatsAppCommerceCommand(text)).toEqual({ type: "STEP_UP_REQUIRED", command: expect.any(String) });
    }
    expect(parseWhatsAppCommerceCommand("please add 2kg tomatoes")).toEqual({ type: "UNSUPPORTED" });
  });
});
