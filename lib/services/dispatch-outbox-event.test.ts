import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { dispatchOutboxEvent, UnsupportedOutboxEventError } from "./dispatch-outbox-event";
import type { ClaimedOutboxEvent } from "./outbox-lease";
import { processWhatsAppInboundMessage, WhatsAppInboundIdentityConflictError } from "./process-whatsapp-inbound-message";

vi.mock("./process-whatsapp-inbound-message", async (original) => ({
  ...await original<typeof import("./process-whatsapp-inbound-message")>(), processWhatsAppInboundMessage: vi.fn(),
}));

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

beforeEach(() => { vi.mocked(processWhatsAppInboundMessage).mockReset(); });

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
      whatsAppInboundMessage: { findUnique: vi.fn().mockResolvedValue(null), updateMany },
    } as unknown as PrismaClient;
    vi.mocked(processWhatsAppInboundMessage).mockRejectedValueOnce(
      new Error("private buyer message and secret token"),
    );

    await expect(dispatchOutboxEvent(db, event)).rejects.toThrow("WHATSAPP_INBOUND_PROCESSING_FAILED");
    expect(updateMany).toHaveBeenCalledWith({
      where: { providerMessageId: "wamid.safe-error-test", fromE164: "+254712345678", kind: "text",
        providerTimestamp: new Date(1795880000 * 1000), requestsOptOut: false, processedAt: null },
      data: { processError: "INBOUND_PROCESSING_FAILED" },
    });
    expect(JSON.stringify(updateMany.mock.calls)).not.toContain("private buyer message");
    expect(JSON.stringify(updateMany.mock.calls)).not.toContain("secret token");
  });

  it("continues other senders while preserving same-sender order after a processing failure", async () => {
    const message = (id: string, from: string) => ({ id, from, timestamp: "1795880000", type: "text", text: { body: "hello" } });
    const mixed = { object: "whatsapp_business_account", entry: [{ id: "1577507910876637", changes: [{ field: "messages", value: {
      metadata, messages: [message("wamid.a1", "12025550101"), message("wamid.b1", "12025550102"),
        message("wamid.a2", "12025550101"), message("wamid.b2", "12025550102")],
    } }] }] };
    const updateMany = vi.fn().mockRejectedValue(new Error("synthetic database write failure"));
    const db = { whatsAppWebhookReceipt: { findUnique: vi.fn().mockResolvedValue({ id: "r", payload: mixed }) },
      whatsAppInboundMessage: { findUnique: vi.fn().mockResolvedValue(null), updateMany } } as unknown as PrismaClient;
    vi.mocked(processWhatsAppInboundMessage).mockRejectedValueOnce(new Error("synthetic private exception"));
    await expect(dispatchOutboxEvent(db, event)).rejects.toThrow("WHATSAPP_INBOUND_PROCESSING_FAILED");
    expect(vi.mocked(processWhatsAppInboundMessage).mock.calls.map((call) => call[1].providerMessageId))
      .toEqual(["wamid.a1", "wamid.b1", "wamid.b2"]);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(updateMany.mock.calls)).not.toContain("synthetic private exception");
  });

  it("does not mark an existing row failed when a provider ID has conflicting identity or content", async () => {
    const message = { id: "wamid.conflict", from: "12025550101", timestamp: "1795880000", type: "text", text: { body: "hello" } };
    const mixed = { object: "whatsapp_business_account", entry: [{ id: "1577507910876637", changes: [{ field: "messages", value: { metadata, messages: [message] } }] }] };
    const updateMany = vi.fn();
    const db = { whatsAppWebhookReceipt: { findUnique: vi.fn().mockResolvedValue({ id: "r", payload: mixed }) },
      whatsAppInboundMessage: { findUnique: vi.fn().mockResolvedValue(null), updateMany } } as unknown as PrismaClient;
    vi.mocked(processWhatsAppInboundMessage).mockRejectedValueOnce(new WhatsAppInboundIdentityConflictError());
    await expect(dispatchOutboxEvent(db, event)).rejects.toThrow("WHATSAPP_INBOUND_PROCESSING_FAILED");
    expect(updateMany).not.toHaveBeenCalled();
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
