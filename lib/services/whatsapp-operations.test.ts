import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { getWhatsAppOperationsSample } from "./whatsapp-operations";

const now = new Date("2026-11-29T10:00:00Z");
const owner = { actorStaffUserId: "owner", staffSessionId: "session", mfaVerifiedAt: now };
const valid = { object: "whatsapp_business_account", entry: [{ id: "1577507910876637", changes: [{ field: "messages", value: {
  metadata: { phone_number_id: "1410689095470986", display_phone_number: "254724317010" },
  messages: [{ id: "wamid.in", from: "254700000001", timestamp: "1795881600", type: "text", text: { body: "STOP" } }],
  statuses: [{ id: "wamid.out", recipient_id: "254700000001", timestamp: "1795881601", status: "delivered" }],
} }] }] };
const mixed = { ...valid, entry: [...valid.entry, { ...valid.entry[0], id: "999999999999999" }] };

function setup(role = "OWNER") {
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    staffSession: { findUnique: vi.fn().mockResolvedValue({ staffUserId: "owner", mfaVerifiedAt: now, expiresAt: new Date(now.getTime() + 60_000), revokedAt: null }) },
    staffUser: { findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE", role, mfaEnforced: true, mfaCredential: { verifiedAt: now, enabledAt: now } }) },
    whatsAppWebhookReceipt: { findMany: vi.fn().mockResolvedValue([
      { payloadHash: "validhash", payload: valid, receivedAt: now }, { payloadHash: "foreignhash", payload: mixed, receivedAt: now },
    ]) },
    whatsAppInboundMessage: { findMany: vi.fn().mockResolvedValue([{ processedAt: now, processError: null, requestsOptOut: true }]) },
    whatsAppDeliveryStatusEvent: { findMany: vi.fn().mockResolvedValue([{ providerMessageId: "wamid.out", state: "delivered", providerTimestamp: new Date(1795881601 * 1000), recipientE164: "+254700000001" },
      { providerMessageId: "wamid.out", state: "failed", providerTimestamp: new Date(1795881602 * 1000), recipientE164: "+254700000001" }]) },
    outboxEvent: { findMany: vi.fn().mockResolvedValue([{ id: "event-1", processedAt: null, deadLetteredAt: now, attempts: 8, leaseExpiresAt: null, lastError: "OUTBOX_PROCESSING_FAILED" }]) },
    idempotencyRecord: { findUnique: vi.fn().mockResolvedValue(null) },
    auditEvent: { findFirst: vi.fn().mockResolvedValue({ createdAt: now }),
      findMany: vi.fn().mockResolvedValue([{ entityId: "validhash", metadata: { unsupportedScopedCount: 1, unscopedCount: 1, sanitizedCount: 1 } }]),
      create: vi.fn().mockResolvedValue({ id: "audit" }) },
  };
  const db = { $transaction: vi.fn(async (f: (client: unknown) => unknown) => f(tx)) } as unknown as PrismaClient;
  return { db, tx };
}

describe("redacted WhatsApp operations sample", () => {
  it("includes only approved complete receipt payloads and matching stored status events", async () => {
    const { db, tx } = setup(); const result = await getWhatsAppOperationsSample(db, owner, () => now);
    expect(result.connection).toBe("UNKNOWN"); expect(result.outboundControl).toBe("PAUSED");
    expect(result.sample.scopedReceipts).toBe(1); expect(result.inbound).toMatchObject({ persisted: 1, processed: 1, optOuts: 1 });
    expect(result.deliveryStatusEvents).toMatchObject({ delivered: 1, failed: 0 });
    expect(result.queue).toMatchObject({ deadLettered: 1, withRetryAttempts: 1 });
    expect(result.unhandled.inbound).toBe(3);
    expect(result.unavailable).toContain("unsupported-only receipts outside this sample");
    expect(result.deadLetterEventIds).toEqual(["event-1"]);
    expect(tx.outboxEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ aggregateId: { in: ["validhash"] } }) }));
    expect(tx.auditEvent.create).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain("254700000001");
    expect(JSON.stringify(result)).not.toContain("wamid.out");
    expect(JSON.stringify(result)).not.toContain("STOP");
  });

  it("rejects a non-owner before reading any records", async () => {
    const { db, tx } = setup("OPERATIONS");
    await expect(getWhatsAppOperationsSample(db, owner, () => now)).rejects.toThrow("Operations unavailable");
    expect(tx.whatsAppWebhookReceipt.findMany).not.toHaveBeenCalled();
    expect(tx.auditEvent.create).not.toHaveBeenCalled();
  });

  it("refuses to return a sample when authorization expires during its reads", async () => {
    const { db, tx } = setup(); let checks = 0;
    const clock = () => ++checks === 1 ? now : new Date(now.getTime() + 60_000);
    await expect(getWhatsAppOperationsSample(db, owner, clock)).rejects.toThrow("Operations unavailable");
    expect(tx.auditEvent.create).not.toHaveBeenCalled();
  });
});
