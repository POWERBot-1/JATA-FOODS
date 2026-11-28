import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { dispatchOutboxEvent, UnsupportedOutboxEventError } from "./dispatch-outbox-event";
import type { ClaimedOutboxEvent } from "./outbox-lease";

const event: ClaimedOutboxEvent = {
  id: "event-1",
  aggregateType: "WHATSAPP_WEBHOOK",
  aggregateId: "a".repeat(64),
  eventType: "whatsapp.webhook.received",
  payload: {},
  attempts: 1,
  leaseToken: "lease-1",
};
const payload = { object: "whatsapp_business_account", entry: [] };

describe("outbox event dispatch", () => {
  it("acknowledges a durable verified webhook receipt", async () => {
    const findUnique = vi.fn().mockResolvedValue({ id: "receipt-1", payload });
    const db = { whatsAppWebhookReceipt: { findUnique } } as unknown as PrismaClient;
    await expect(dispatchOutboxEvent(db, event)).resolves.toBe("acknowledged");
    expect(findUnique).toHaveBeenCalledWith({
      where: { payloadHash: "a".repeat(64) },
      select: { id: true, payload: true },
    });
  });

  it("fails retryably when the receipt is missing", async () => {
    const db = {
      whatsAppWebhookReceipt: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    await expect(dispatchOutboxEvent(db, event)).rejects.toThrow("receipt is missing");
  });

  it("rejects unsupported event types rather than silently dropping them", async () => {
    const db = { whatsAppWebhookReceipt: { findUnique: vi.fn() } } as unknown as PrismaClient;
    await expect(dispatchOutboxEvent(db, { ...event, eventType: "orders.created" }))
      .rejects.toBeInstanceOf(UnsupportedOutboxEventError);
    expect(db.whatsAppWebhookReceipt.findUnique).not.toHaveBeenCalled();
  });

  it("rejects malformed webhook aggregate identifiers", async () => {
    const db = { whatsAppWebhookReceipt: { findUnique: vi.fn() } } as unknown as PrismaClient;
    await expect(dispatchOutboxEvent(db, { ...event, aggregateId: "not-a-hash" }))
      .rejects.toBeInstanceOf(UnsupportedOutboxEventError);
  });
});
