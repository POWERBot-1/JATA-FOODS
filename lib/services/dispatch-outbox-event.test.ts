import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { dispatchOutboxEvent, UnsupportedOutboxEventError } from "./dispatch-outbox-event";
import type { ClaimedOutboxEvent } from "./outbox-lease";
import { processWhatsAppInboundMessage } from "./process-whatsapp-inbound-message";

vi.mock("./process-whatsapp-inbound-message", () => ({ processWhatsAppInboundMessage: vi.fn() }));

const event: ClaimedOutboxEvent = {
  id: "event-1",
  aggregateType: "WHATSAPP_WEBHOOK",
  aggregateId: "a".repeat(64),
  eventType: "whatsapp.webhook.received",
  payload: {},
  attempts: 1,
  leaseToken: "lease-1",
};
const metadata = { phone_number_id: "1410689095470986", display_phone_number: "254724317010" };
const payload = { object: "whatsapp_business_account", entry: [{ id: "1577507910876637", changes: [{ field: "messages", value: { metadata } }] }] };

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

  it("records only a safe error code when inbound processing fails", async () => {
    const inboundPayload = {
      object: "whatsapp_business_account",
      entry: [{
        id: "1577507910876637",
        changes: [{
          field: "messages",
          value: {
            metadata,
            contacts: [],
            messages: [{
              id: "wamid.safe-error-test",
              from: "254712345678",
              timestamp: "1795880000",
              type: "text",
              text: { body: "private buyer message" },
            }],
          },
        }],
      }],
    };
    const findUnique = vi.fn().mockResolvedValue({ id: "receipt-1", payload: inboundPayload });
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const db = {
      whatsAppWebhookReceipt: { findUnique },
      whatsAppInboundMessage: { updateMany },
    } as unknown as PrismaClient;
    vi.mocked(processWhatsAppInboundMessage).mockRejectedValueOnce(
      new Error("private buyer message and secret token"),
    );

    await expect(dispatchOutboxEvent(db, event)).rejects.toThrow("private buyer message and secret token");
    expect(updateMany).toHaveBeenCalledWith({
      where: { providerMessageId: "wamid.safe-error-test", processedAt: null },
      data: { processError: "INBOUND_PROCESSING_FAILED" },
    });
    expect(JSON.stringify(updateMany.mock.calls)).not.toContain("private buyer message");
    expect(JSON.stringify(updateMany.mock.calls)).not.toContain("secret token");
  });

  it("rejects a legacy receipt from a foreign WABA before dispatch", async () => {
    const foreign = { ...payload, entry: [{ ...payload.entry[0], id: "999999999999999" }] };
    const db = { whatsAppWebhookReceipt: { findUnique: vi.fn().mockResolvedValue({ id: "r", payload: foreign }) } } as unknown as PrismaClient;
    await expect(dispatchOutboxEvent(db, event)).rejects.toThrow("outside the approved account");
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
