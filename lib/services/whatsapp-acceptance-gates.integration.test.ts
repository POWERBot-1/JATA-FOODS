import { createHash, createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { ingestVerifiedWhatsAppWebhook } from "./whatsapp-webhook-ingest";
import { processWhatsAppInboundMessage } from "./process-whatsapp-inbound-message";
import { WHATSAPP_OPT_OUT_SCOPE, whatsAppOptOutKey } from "./whatsapp-consent";
import { hasUnreviewedWhatsAppInbound } from "./whatsapp-unhandled-boundary";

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

const enabled = process.env.JATA_FOODS_INTEGRATION === "1" &&
  process.env.DATABASE_URL === "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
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
  let verifiedDisposable = false;
  beforeAll(async () => {
    const [identity] = await db.$queryRaw<Array<{ name: string; role: string; dir: string; port: number }>>`
      SELECT current_database() AS name, current_user AS role, current_setting('data_directory') AS dir, inet_server_port() AS port`;
    const expectedDir = process.env.GITHUB_ACTIONS === "true" ? "/var/lib/postgresql/data" : `${process.cwd()}/node_modules/.lab/main`;
    if (!identity || identity.name !== "jata_foods_ci" || identity.role !== "ci" || identity.dir !== expectedDir || identity.port !== 5432) {
      throw new Error("Not the disposable WhatsApp test database");
    }
    verifiedDisposable = true;
  });
  afterAll(async () => {
    if (!verifiedDisposable) { await db.$disconnect(); return; }
    await db.whatsAppConversation.deleteMany({ where: { senderE164 } });
    await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: { startsWith: `wamid.gate-${run}-` } } });
    await db.whatsAppDeliveryStatusEvent.deleteMany({ where: { providerMessageId: { startsWith: `wamid.gate-${run}-` } } });
    await db.outboxEvent.deleteMany({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: { in: [...receiptHashes] } } });
    await db.auditEvent.deleteMany({ where: { entityId: { in: [...receiptHashes] }, action: { in: ["WHATSAPP_UNHANDLED_WEBHOOK", "WHATSAPP_FOREIGN_WEBHOOK_EXCLUDED", "WHATSAPP_INBOUND_OPT_OUT"] } } });
    await db.idempotencyRecord.deleteMany({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(senderE164) } });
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

  it("isolates foreign or unattributable WABA entries while still rejecting wrong configuration", async () => {
    const payload = JSON.parse(payloadBody({ nonce: `${run}-mixed-waba` }).toString("utf8"));
    for (const foreign of ["999999999999999", undefined]) {
      const mixed = structuredClone(payload);
      const other = structuredClone(mixed.entry[0]);
      other.id = foreign;
      other.changes[0].value.private_foreign = `private-${run}`;
      mixed.entry.push(other);
      const body = Buffer.from(JSON.stringify(mixed));
      const hash = createHash("sha256").update(body).digest("hex");
      try {
        await expect(ingestVerifiedWhatsAppWebhook(db, input(body))).resolves.toBe("accepted");
        const receipt = await db.whatsAppWebhookReceipt.findUniqueOrThrow({ where: { payloadHash: hash } });
        expect(JSON.stringify(receipt.payload)).not.toContain(`private-${run}`);
        if (foreign === undefined) {
          expect(await db.auditEvent.findFirst({ where: { action: "WHATSAPP_UNHANDLED_WEBHOOK", entityId: hash } }))
            .toMatchObject({ metadata: expect.objectContaining({ unscopedCount: 1, inboundCount: 1 }) });
        } else {
          expect(await db.auditEvent.findFirst({ where: { action: "WHATSAPP_FOREIGN_WEBHOOK_EXCLUDED", entityId: hash } }))
            .toMatchObject({ metadata: { foreignCount: 1 } });
        }
      } finally {
        await db.auditEvent.deleteMany({ where: { entityId: hash, action: "WHATSAPP_UNHANDLED_WEBHOOK" } });
      }
    }
    const body = payloadBody({ nonce: `${run}-wrong-config-waba` });
    await expect(ingestVerifiedWhatsAppWebhook(db, input(body, { wabaId: "999999999999999" }))).rejects.toThrow("PHONE_MISMATCH");
  });

  it.each(["history", "smb_message_echoes", "smb_app_state_sync", "account_update"])(
    "persists a scoped STOP and holds review for a mixed messages/%s callback", async (field) => {
      const id = `wamid.gate-${run}-mixed-${field}`;
      const payload = JSON.parse(payloadBody({ nonce: `${run}-mixed-${field}`,
        inbound: [{ id, from: senderDigits, text: "STOP" }] }).toString("utf8"));
      payload.entry[0].changes.push({ field, value: { synthetic: true } });
      const body = Buffer.from(JSON.stringify(payload));
      const hash = createHash("sha256").update(body).digest("hex");
      try {
        await expect(ingestVerifiedWhatsAppWebhook(db, input(body))).resolves.toBe("accepted");
        await expect(ingestVerifiedWhatsAppWebhook(db, input(body))).resolves.toBe("duplicate");
        expect(await db.whatsAppWebhookReceipt.count({ where: { payloadHash: hash } })).toBe(1);
        expect(await db.whatsAppInboundMessage.count({ where: { providerMessageId: id, requestsOptOut: true } })).toBe(1);
        expect(await db.idempotencyRecord.count({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(senderE164) } })).toBe(1);
        expect(await db.$transaction((tx) => hasUnreviewedWhatsAppInbound(tx))).toBe(true);
        expect(await processWhatsAppInboundMessage(db, { providerMessageId: id })).toMatchObject({ outcome: "opted-out" });
      } finally {
        await db.auditEvent.deleteMany({ where: { entityId: hash, action: "WHATSAPP_UNHANDLED_WEBHOOK" } });
      }
    },
  );

  it("holds an exact-phone unsupported-only callback for review without fabricating a worker event", async () => {
    const body = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1577507910876637", changes: [{
      field: "history", value: { metadata: { phone_number_id: phoneNumberId, display_phone_number: "254724317010" }, synthetic: "review-only" },
    }] }] }));
    const hash = createHash("sha256").update(body).digest("hex");
    try {
      await expect(ingestVerifiedWhatsAppWebhook(db, input(body))).resolves.toBe("accepted");
      await expect(ingestVerifiedWhatsAppWebhook(db, input(body))).resolves.toBe("duplicate");
      const receipt = await db.whatsAppWebhookReceipt.findUniqueOrThrow({ where: { payloadHash: hash } });
      expect(JSON.stringify(receipt.payload)).toContain("review-only");
      expect(await db.outboxEvent.count({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: hash } })).toBe(0);
      expect(await db.auditEvent.findFirst({ where: { action: "WHATSAPP_UNHANDLED_WEBHOOK", entityId: hash } }))
        .toMatchObject({ metadata: expect.objectContaining({ unsupportedScopedCount: 1, inboundCount: 1 }) });
      expect(await db.$transaction((tx) => hasUnreviewedWhatsAppInbound(tx))).toBe(true);
    } finally {
      await db.auditEvent.deleteMany({ where: { entityId: hash, action: "WHATSAPP_UNHANDLED_WEBHOOK" } });
    }
  });

  it("rolls back a mixed STOP on late database failure, rejects bad signatures and safely accepts a retry", async () => {
    const faultDigits = `254799${String(Date.now()).slice(-6)}`;
    const address = `+${faultDigits}`;
    const id = `wamid.gate-${run}-fault`;
    const buyer = await db.buyer.create({ data: { legalName: `Synthetic failure ${run}`, businessType: "TEST", status: "ACTIVE",
      contacts: { create: { name: "Synthetic", phoneE164: address, isActive: true } },
      consents: { create: { channel: "WHATSAPP", address, status: "GRANTED", source: "TEST" } } } });
    const payload = JSON.parse(payloadBody({ nonce: `${run}-fault`, inbound: [{ id, from: faultDigits, text: "STOP" }] }).toString("utf8"));
    payload.entry[0].changes.push({ field: "history", value: {} });
    const body = Buffer.from(JSON.stringify(payload));
    const hash = createHash("sha256").update(body).digest("hex");
    const failureDb = {
      whatsAppWebhookReceipt: db.whatsAppWebhookReceipt,
      $transaction: (fn: (tx: Prisma.TransactionClient) => Promise<unknown>, options: { maxWait: number; timeout: number }) =>
        db.$transaction(async (tx) => {
          const audit = new Proxy(tx.auditEvent, { get(target, key, receiver) {
            if (key === "create") return (args: Parameters<typeof tx.auditEvent.create>[0]) => {
              if (args.data.action === "WHATSAPP_INBOUND_OPT_OUT") throw new Error("synthetic late database failure");
              return target.create(args);
            };
            return Reflect.get(target, key, receiver);
          } });
          const faultyTx = new Proxy(tx, { get(target, key, receiver) {
            return key === "auditEvent" ? audit : Reflect.get(target, key, receiver);
          } });
          return fn(faultyTx);
        }, options),
    } as unknown as PrismaClient;
    try {
      await expect(ingestVerifiedWhatsAppWebhook(db, input(body, { signatureHeader: "sha256=" + "0".repeat(64) })))
        .rejects.toThrow("INVALID_SIGNATURE");
      await expect(ingestVerifiedWhatsAppWebhook(failureDb, input(body))).rejects.toThrow("PERSISTENCE_FAILURE");
      expect(await db.whatsAppWebhookReceipt.count({ where: { payloadHash: hash } })).toBe(0);
      expect(await db.outboxEvent.count({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: hash } })).toBe(0);
      expect(await db.whatsAppInboundMessage.count({ where: { providerMessageId: id } })).toBe(0);
      expect(await db.auditEvent.count({ where: { entityId: hash } })).toBe(0);
      expect(await db.idempotencyRecord.count({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(address) } })).toBe(0);
      expect(await db.messagingConsent.findFirstOrThrow({ where: { buyerId: buyer.id, address } })).toMatchObject({ status: "GRANTED" });
      await expect(ingestVerifiedWhatsAppWebhook(db, input(body))).resolves.toBe("accepted");
      await expect(ingestVerifiedWhatsAppWebhook(db, input(body))).resolves.toBe("duplicate");
      expect(await db.idempotencyRecord.count({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(address) } })).toBe(1);
      expect(await db.messagingConsent.findFirstOrThrow({ where: { buyerId: buyer.id, address } })).toMatchObject({ status: "REVOKED" });
    } finally {
      await db.auditEvent.deleteMany({ where: { entityId: hash } });
      await db.idempotencyRecord.deleteMany({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(address) } });
      await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: id } });
      await db.messagingConsent.deleteMany({ where: { buyerId: buyer.id } });
      await db.buyerContact.deleteMany({ where: { buyerId: buyer.id } });
      await db.buyer.delete({ where: { id: buyer.id } });
    }
  });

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
