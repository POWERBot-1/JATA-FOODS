import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { processWhatsAppInboundMessage } from "./process-whatsapp-inbound-message";

function setup(overrides: Record<string, unknown> = {}) {
  const message = {
    id: "inbound-1",
    providerMessageId: "wamid.test-1",
    fromE164: "+254700000001",
    kind: "text",
    text: "CATALOG",
    requestsOptOut: false,
    processedAt: null,
    providerTimestamp: new Date("2026-11-28T10:00:00.000Z"),
  };
  const transactionQueryRaw = vi.fn().mockResolvedValue([]);
  const db = {
    whatsAppInboundMessage: {
      findUnique: vi.fn().mockResolvedValue(message),
      findFirst: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback({
      ...db,
      $queryRaw: transactionQueryRaw,
    })),
    buyerContact: { findMany: vi.fn().mockResolvedValue([]) },
    messagingConsent: { findMany: vi.fn().mockResolvedValue([]) },
    idempotencyRecord: { findUnique: vi.fn().mockResolvedValue(null) },
    whatsAppConversation: {
      upsert: vi.fn(),
      update: vi.fn(),
    },
    ...overrides,
  } as unknown as PrismaClient;
  return { db, message, transactionQueryRaw };
}

describe("WhatsApp buyer conversation identity and safety gates", () => {
  it("holds a PostgreSQL transaction-scoped advisory lock for the sender while processing", async () => {
    const { db, transactionQueryRaw } = setup();
    await processWhatsAppInboundMessage(db, { providerMessageId: "wamid.test-1" });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(transactionQueryRaw).toHaveBeenCalledTimes(1);
    expect(transactionQueryRaw).toHaveBeenCalledWith(expect.objectContaining({
      values: expect.arrayContaining(["+254700000001"]),
    }));
  });

  it("rejects a receipt whose provider ID resolves to a different sender or message", async () => {
    const expected = { fromE164: "+254700000001", kind: "text", text: "CATALOG", interactiveId: null,
      providerTimestamp: new Date("2026-11-28T10:00:00.000Z"), requestsOptOut: false };
    const first = setup();
    await expect(processWhatsAppInboundMessage(first.db, { providerMessageId: "wamid.test-1", expected: { ...expected, fromE164: "+12025550123" } }))
      .rejects.toThrow("WHATSAPP_INBOUND_IDENTITY_CONFLICT");
    expect(first.db.$transaction).not.toHaveBeenCalled();
    const second = setup();
    await expect(processWhatsAppInboundMessage(second.db, { providerMessageId: "wamid.test-1", expected: { ...expected, text: "different" } }))
      .rejects.toThrow("WHATSAPP_INBOUND_IDENTITY_CONFLICT");
    expect(second.db.whatsAppConversation.upsert).not.toHaveBeenCalled();
    expect(second.db.whatsAppInboundMessage.updateMany).not.toHaveBeenCalled();
  });

  it("does not guess an unmatched sender identity and routes to human handoff", async () => {
    const { db } = setup();
    const result = await processWhatsAppInboundMessage(db, { providerMessageId: "wamid.test-1" });
    expect(result).toEqual({ outcome: "handoff", reason: "UNMATCHED_BUYER_CONTACT" });
    expect(db.whatsAppConversation.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ state: "HUMAN_HANDOFF", handoffReason: "UNMATCHED_BUYER_CONTACT" }),
    }));
    expect(db.whatsAppInboundMessage.updateMany).toHaveBeenCalled();
  });

  it("routes unsupported content to a human instead of silently treating it as handled", async () => {
    const { db, message } = setup();
    message.kind = "unsupported";
    message.text = "";
    await expect(processWhatsAppInboundMessage(db, { providerMessageId: "wamid.test-1" }))
      .resolves.toEqual({ outcome: "handoff", reason: "UNSUPPORTED_MESSAGE_TYPE" });
    expect(db.whatsAppConversation.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ state: "HUMAN_HANDOFF", handoffReason: "UNSUPPORTED_MESSAGE_TYPE" }),
    }));
    expect(db.whatsAppInboundMessage.updateMany).toHaveBeenCalled();
  });

  it("does not guess when a phone number matches multiple active buyer contacts", async () => {
    const contacts = [
      { id: "contact-1", buyerId: "buyer-1", isApprover: true },
      { id: "contact-2", buyerId: "buyer-2", isApprover: true },
    ];
    const { db } = setup({
      buyerContact: { findMany: vi.fn().mockResolvedValue(contacts) },
    });
    const result = await processWhatsAppInboundMessage(db, { providerMessageId: "wamid.test-1" });
    expect(result).toEqual({ outcome: "handoff", reason: "AMBIGUOUS_SHARED_PHONE" });
    expect(db.whatsAppConversation.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ state: "HUMAN_HANDOFF" }),
    }));
  });

  it("blocks automation if the sender address has any revoked WhatsApp consent", async () => {
    const contacts = [{ id: "contact-1", buyerId: "buyer-1", isApprover: true }];
    const { db } = setup({
      buyerContact: { findMany: vi.fn().mockResolvedValue(contacts) },
      messagingConsent: { findMany: vi.fn().mockResolvedValue([
        { buyerId: "buyer-1", status: "GRANTED" },
        { buyerId: "buyer-2", status: "REVOKED" },
      ]) },
    });
    const result = await processWhatsAppInboundMessage(db, { providerMessageId: "wamid.test-1" });
    expect(result).toEqual({ outcome: "handoff", reason: "WHATSAPP_CONSENT_NOT_GRANTED_OR_REVOKED" });
  });

  it("honors an address-level opt-out even when a later buyer consent says granted", async () => {
    const { db } = setup({
      buyerContact: { findMany: vi.fn().mockResolvedValue([{ id: "contact-1", buyerId: "buyer-1" }]) },
      messagingConsent: { findMany: vi.fn().mockResolvedValue([{ buyerId: "buyer-1", status: "GRANTED" }]) },
      idempotencyRecord: { findUnique: vi.fn().mockResolvedValue({ id: "durable-stop" }) },
    });
    await expect(processWhatsAppInboundMessage(db, { providerMessageId: "wamid.test-1" }))
      .resolves.toEqual({ outcome: "handoff", reason: "WHATSAPP_CONSENT_NOT_GRANTED_OR_REVOKED" });
  });

  it("marks an exact opt-out as processed without resolving identity or replying", async () => {
    const { db } = setup();
    (db.whatsAppInboundMessage.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "inbound-1", providerMessageId: "wamid.test-1", fromE164: "+254700000001", requestsOptOut: true, processedAt: null,
    });
    const result = await processWhatsAppInboundMessage(db, { providerMessageId: "wamid.test-1" });
    expect(result).toEqual({ outcome: "opted-out" });
    expect(db.buyerContact.findMany).not.toHaveBeenCalled();
    expect(db.whatsAppInboundMessage.updateMany).toHaveBeenCalled();
  });

  it("does not process or answer a conversation already in human handoff", async () => {
    const contacts = [{ id: "contact-1", buyerId: "buyer-1", isApprover: true }];
    const { db } = setup({
      buyerContact: { findMany: vi.fn().mockResolvedValue(contacts) },
      messagingConsent: { findMany: vi.fn().mockResolvedValue([{ buyerId: "buyer-1", status: "GRANTED" }]) },
      whatsAppConversation: {
        upsert: vi.fn().mockResolvedValue({
          id: "conversation-1", state: "HUMAN_HANDOFF", buyerId: "buyer-1",
          buyerContactId: "contact-1", handoffReason: "STAFF_REVIEW",
          basket: [],
        }),
        update: vi.fn(),
      },
    });
    const result = await processWhatsAppInboundMessage(db, { providerMessageId: "wamid.test-1" });
    expect(result).toEqual({ outcome: "handoff", reason: "STAFF_REVIEW" });
    expect(db.whatsAppConversation.update).not.toHaveBeenCalled();
  });

  it("does not authorize buyer commands from an approver contact and consent alone", async () => {
    for (const text of ["CATALOG", "ADD TEST 1", "CART", "SITES", "QUOTE", "ACCEPT TEST-123 1"]) {
      const { db, message } = setup({
        buyerContact: { findMany: vi.fn().mockResolvedValue([{ id: "contact-1", buyerId: "buyer-1", isApprover: true }]) },
        messagingConsent: { findMany: vi.fn().mockResolvedValue([{ buyerId: "buyer-1", status: "GRANTED" }]) },
        whatsAppConversation: { upsert: vi.fn().mockResolvedValue({ state: "AUTOMATED", buyerId: "buyer-1", buyerContactId: "contact-1", basket: [] }), update: vi.fn() },
      });
      message.text = text;
      await expect(processWhatsAppInboundMessage(db, { providerMessageId: "wamid.test-1" }))
        .resolves.toEqual({ outcome: "handoff", reason: "BUYER_AUTHORITY_UNAVAILABLE" });
      expect(db.whatsAppConversation.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: "HUMAN_HANDOFF", lastResponse: null }) }));
    }
  });

  it("ignores duplicate inbound processing", async () => {
    const { db } = setup();
    (db.whatsAppInboundMessage.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "inbound-1", providerMessageId: "wamid.test-1", fromE164: "+254700000001", processedAt: new Date(),
    });
    await expect(processWhatsAppInboundMessage(db, { providerMessageId: "wamid.test-1" }))
      .resolves.toEqual({ outcome: "duplicate" });
    expect(db.buyerContact.findMany).not.toHaveBeenCalled();
  });
});
