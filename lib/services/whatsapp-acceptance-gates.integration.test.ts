import { createHash, createHmac } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { ingestVerifiedWhatsAppWebhook } from "./whatsapp-webhook-ingest";
import { processWhatsAppInboundMessage } from "./process-whatsapp-inbound-message";

/**
 * Acceptance gates for the WhatsApp receive path, exercised against a disposable
 * PostgreSQL database.
 *
 * These prove properties, not Meta connectivity. A green run here means the
 * application refuses what it should refuse and converges when the same event
 * arrives more than once. It says nothing about whether a WABA, number or app
 * exists — see docs/WHATSAPP_CLOUD_API_PROVISIONING_RUNBOOK.md.
 */
const db = createDbClient();

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const secret = "acceptance-gate-webhook-secret-at-least-32-bytes";
const phoneNumberId = "1410689095470986";
const OTHER_NUMBER_ID = "555555555555555";
const TAMPERED = Buffer.from('{"object":"whatsapp_business_account","entry":[]}');

interface PayloadOptions {
  inbound?: Array<{ id: string; from: string; text: string }>;
  statuses?: Array<{ id: string; recipient: string; state: string; errorCode?: number }>;
  nonce?: string;
}

function payloadBody(options: PayloadOptions = {}): Buffer {
  const inbound = options.inbound ?? [];
  const statuses = options.statuses ?? [];
  return Buffer.from(JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{
      id: "1577507910876637",
      changes: [{
        field: "messages",
        value: {
          messaging_product: "whatsapp",
          metadata: { phone_number_id: phoneNumberId, display_phone_number: "254724317010" },
          contacts: inbound.map((m) => ({ wa_id: m.from, profile: { name: "Gate Buyer" } })),
          messages: inbound.map((m) => ({
            id: m.id,
            from: m.from,
            timestamp: "1795881700",
            type: "text",
            text: { body: m.text },
          })),
          statuses: statuses.map((s) => ({
            id: s.id,
            recipient_id: s.recipient,
            timestamp: "1795881701",
            status: s.state,
            ...(s.errorCode ? { errors: [{ code: s.errorCode, title: "test" }] } : {}),
          })),
          // Keeps exact-payload deduplication from collapsing independent test cases.
          test_nonce: options.nonce ?? "gate-0",
        },
      }],
    }],
  }));
}

function sign(body: Buffer): string {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
}

const receiptHashes = new Set<string>();
function input(body: Buffer, overrides: Partial<Parameters<typeof ingestVerifiedWhatsAppWebhook>[1]> = {}) {
  receiptHashes.add(createHash("sha256").update(body).digest("hex"));
  return {
    rawBody: body,
    signatureHeader: sign(body),
    appSecret: secret,
    businessPhoneE164: "+254724317010",
    phoneNumberId,
    wabaId: "1577507910876637",
    ...overrides,
  };
}

/** Unique per run so a leftover row from a previous run cannot mask a regression. */
const run = `gate${Date.now()}`;
// Meta sends wa_id / from / recipient_id as bare digits (no "+"). The parser
// rejects any other shape, so the fixture must match what Meta actually sends.
const senderDigits = `2547${String(Date.now()).slice(-8)}`;
const senderE164 = `+${senderDigits}`;

describe.skipIf(!enabled)("WhatsApp acceptance gates on disposable PostgreSQL", () => {
  afterAll(async () => {
    await db.whatsAppConversation.deleteMany({ where: { senderE164 } });
    await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: { startsWith: `wamid.gate-${run}-` } } });
    await db.whatsAppDeliveryStatusEvent.deleteMany({ where: { providerMessageId: { startsWith: `wamid.gate-${run}-` } } });
    await db.outboxEvent.deleteMany({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: { in: [...receiptHashes] } } });
    await db.whatsAppWebhookReceipt.deleteMany({ where: { payloadHash: { in: [...receiptHashes] } } });
    await db.$disconnect();
  });

  it("rejects a body whose bytes were altered after signing, even with a well-formed header", async () => {
    const signed = payloadBody({ nonce: `${run}-tamper` });
    const header = sign(signed);
    await expect(ingestVerifiedWhatsAppWebhook(db, {
      rawBody: TAMPERED,
      signatureHeader: header,
      appSecret: secret,
      businessPhoneE164: "+254724317010",
      phoneNumberId,
      wabaId: "1577507910876637",
    })).rejects.toThrow("INVALID_SIGNATURE");

    // No receipt may be written for a rejected body.
    expect(await db.whatsAppWebhookReceipt.count({
      where: { payloadHash: createHash("sha256").update(TAMPERED).digest("hex") },
    })).toBe(0);
  });

  it("rejects a valid signature produced with a different app secret", async () => {
    const body = payloadBody({ nonce: `${run}-wrong-secret` });
    await expect(ingestVerifiedWhatsAppWebhook(db, {
      rawBody: body,
      signatureHeader: sign(body),
      appSecret: "a-completely-different-app-secret-32b",
      businessPhoneE164: "+254724317010",
      phoneNumberId,
      wabaId: "1577507910876637",
    })).rejects.toThrow("INVALID_SIGNATURE");
  });

  it("rejects a correctly signed payload addressed to a different WABA phone number", async () => {
    const body = payloadBody({ nonce: `${run}-other-number` });
    await expect(ingestVerifiedWhatsAppWebhook(db, input(body, { phoneNumberId: OTHER_NUMBER_ID })))
      .rejects.toThrow("PHONE_MISMATCH");
    expect(await db.whatsAppWebhookReceipt.count({
      where: { payload: { path: ["entry", "0", "changes", "0", "value", "test_nonce"], equals: `${run}-other-number` } },
    })).toBe(0);
  });

  it("rejects a signed callback containing any foreign or missing WABA before persistence", async () => {
    const payload = JSON.parse(payloadBody({ nonce: `${run}-mixed-waba` }).toString("utf8"));
    for (const foreign of ["999999999999999", undefined]) {
      const mixed = structuredClone(payload);
      mixed.entry.push({ ...mixed.entry[0], id: foreign });
      const body = Buffer.from(JSON.stringify(mixed));
      await expect(ingestVerifiedWhatsAppWebhook(db, input(body))).rejects.toThrow("PHONE_MISMATCH");
      expect(await db.whatsAppWebhookReceipt.count({ where: { payloadHash: createHash("sha256").update(body).digest("hex") } })).toBe(0);
    }
    const body = payloadBody({ nonce: `${run}-wrong-config-waba` });
    await expect(ingestVerifiedWhatsAppWebhook(db, input(body, { wabaId: "999999999999999" }))).rejects.toThrow("PHONE_MISMATCH");
  });

  it.each(["history", "smb_message_echoes", "smb_app_state_sync", "account_update"])(
    "rejects an entire signed mixed messages/%s callback instead of dropping the unsupported field", async (field) => {
      const id = `wamid.gate-${run}-mixed-${field}`;
      // Even an explicit STOP is lost from this attempt when the callback also
      // contains an unsupported field. This documents a release blocker; a
      // failed delivery may be retried by Meta but is not durably recorded here.
      const payload = JSON.parse(payloadBody({ nonce: `${run}-mixed-${field}`,
        inbound: [{ id, from: senderDigits, text: "STOP" }] }).toString("utf8"));
      payload.entry[0].changes.push({ field, value: { synthetic: true } });
      const body = Buffer.from(JSON.stringify(payload));
      await expect(ingestVerifiedWhatsAppWebhook(db, input(body))).rejects.toThrow("PHONE_MISMATCH");
      expect(await db.whatsAppWebhookReceipt.count({ where: { payloadHash: createHash("sha256").update(body).digest("hex") } })).toBe(0);
      expect(await db.whatsAppInboundMessage.count({ where: { providerMessageId: id } })).toBe(0);
    },
  );

  it("converges when the same signed payload is delivered concurrently", async () => {
    const body = payloadBody({
      nonce: `${run}-concurrent`,
      inbound: [{ id: `wamid.gate-${run}-concurrent`, from: senderDigits, text: "hello" }],
    });
    const results = await Promise.allSettled([
      ingestVerifiedWhatsAppWebhook(db, input(body)),
      ingestVerifiedWhatsAppWebhook(db, input(body)),
      ingestVerifiedWhatsAppWebhook(db, input(body)),
      ingestVerifiedWhatsAppWebhook(db, input(body)),
    ]);
    const accepted = results.filter((r) => r.status === "fulfilled" && r.value === "accepted");
    const duplicates = results.filter((r) => r.status === "fulfilled" && r.value === "duplicate");
    const rejected = results.filter((r) => r.status === "rejected");
    // One wins and the other deliveries are acknowledged as duplicates. A 503
    // or another accepted event is not a successful concurrent-replay result.
    expect(accepted).toHaveLength(1);
    expect(duplicates).toHaveLength(3);
    expect(rejected).toHaveLength(0);
    expect(await db.whatsAppInboundMessage.count({
      where: { providerMessageId: `wamid.gate-${run}-concurrent` },
    })).toBe(1);
  });

  it("records a failed delivery status without inventing a message or a conversation", async () => {
    const statusId = `wamid.gate-${run}-failed-out`;
    const body = payloadBody({
      nonce: `${run}-failed-status`,
      statuses: [{ id: statusId, recipient: senderDigits, state: "failed", errorCode: 131026 }],
    });
    await expect(ingestVerifiedWhatsAppWebhook(db, input(body))).resolves.toBe("accepted");
    const events = await db.whatsAppDeliveryStatusEvent.findMany({ where: { providerMessageId: statusId } });
    expect(events).toHaveLength(1);
    // errorCode is stored as text: provider error codes are opaque, and keeping
    // the raw string avoids inventing numeric semantics Meta does not guarantee.
    expect(events[0]).toMatchObject({ state: "failed", errorCode: "131026" });
    // A status event is not a message: nothing may be created in the inbox.
    expect(await db.whatsAppInboundMessage.count({
      where: { providerMessageId: statusId },
    })).toBe(0);
  });

  it("does not answer an unknown sender, and does not create a buyer for one", async () => {
    const providerMessageId = `wamid.gate-${run}-unknown`;
    const body = payloadBody({
      nonce: `${run}-unknown-sender`,
      inbound: [{ id: providerMessageId, from: senderDigits, text: "do you have tomatoes" }],
    });
    await expect(ingestVerifiedWhatsAppWebhook(db, input(body))).resolves.toBe("accepted");
    await expect(processWhatsAppInboundMessage(db, { providerMessageId }))
      .resolves.toMatchObject({ outcome: "handoff" });
    expect(await db.buyer.count({ where: { contacts: { some: { phoneE164: senderE164 } } } })).toBe(0);
  });

  it("does not act on an inbound message twice", async () => {
    const providerMessageId = `wamid.gate-${run}-twice`;
    const body = payloadBody({
      nonce: `${run}-twice`,
      inbound: [{ id: providerMessageId, from: senderDigits, text: "hello again" }],
    });
    await expect(ingestVerifiedWhatsAppWebhook(db, input(body))).resolves.toBe("accepted");
    const first = await processWhatsAppInboundMessage(db, { providerMessageId });
    const second = await processWhatsAppInboundMessage(db, { providerMessageId });
    // The first pass may hand off (unknown sender); the second must not repeat it.
    expect(first.outcome).not.toBe("duplicate");
    expect(second.outcome).toBe("duplicate");
    expect(await db.whatsAppInboundMessage.count({ where: { providerMessageId } })).toBe(1);
  });
});
