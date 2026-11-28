import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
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
  let db: PrismaClient;
  db = {
    whatsAppInboundMessage: {
      findUnique: vi.fn().mockResolvedValue(message),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback({
      ...db,
      $queryRaw: transactionQueryRaw,
    })),
    buyerContact: { findMany: vi.fn().mockResolvedValue([]) },
    messagingConsent: { findMany: vi.fn().mockResolvedValue([]) },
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

  it("does not guess an unmatched sender identity and routes to human handoff", async () => {
    const { db } = setup();
    const result = await processWhatsAppInboundMessage(db, { providerMessageId: "wamid.test-1" });
    expect(result).toEqual({ outcome: "handoff", reason: "UNMATCHED_BUYER_CONTACT" });
    expect(db.whatsAppConversation.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ state: "HUMAN_HANDOFF", handoffReason: "UNMATCHED_BUYER_CONTACT" }),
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
