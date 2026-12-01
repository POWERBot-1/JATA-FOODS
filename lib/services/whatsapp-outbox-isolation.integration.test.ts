import { createHash, createHmac, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { dispatchOutboxEvent } from "./dispatch-outbox-event";
import { failOutboxEvent } from "./outbox-lease";
import { WHATSAPP_OPT_OUT_SCOPE, whatsAppOptOutKey } from "./whatsapp-consent";
import { ingestVerifiedWhatsAppWebhook } from "./whatsapp-webhook-ingest";

const URL = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === URL;
const db = createDbClient();
const run = randomBytes(8).toString("hex");
const suffix = String(Number.parseInt(run.slice(0, 8), 16) % 10_000_000).padStart(7, "0");
const stopped = `+15551${suffix}`;
const prior = `+15552${suffix}`;
const other = `+15553${suffix}`;
const collision = `wamid.collision-${run}`;
const otherId = `wamid.other-${run}`;
const scope = { aggregateType: "WHATSAPP_WEBHOOK", eventType: "whatsapp.webhook.received" } as const;
const secret = "synthetic-webhook-secret-at-least-32-bytes";
const rawBody = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1577507910876637", changes: [{
  field: "messages", value: { metadata: { phone_number_id: "1410689095470986", display_phone_number: "254724317010" },
    messages: [
      { id: collision, from: stopped.slice(1), timestamp: "1795881700", type: "text", text: { body: "STOP" } },
      { id: otherId, from: other.slice(1), timestamp: "1795881701", type: "text", text: { body: "hello" } },
    ] },
}] }] }));
const hash = createHash("sha256").update(rawBody).digest("hex");
const input = { rawBody, signatureHeader: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"),
  appSecret: secret, businessPhoneE164: "+254724317010", phoneNumberId: "1410689095470986", wabaId: "1577507910876637" };
let buyerId = ""; let verifiedDisposable = false;

async function verifyDisposable() {
  const [identity] = await db.$queryRaw<Array<{ name: string; role: string; dir: string; port: number }>>`
    SELECT current_database() AS name, current_user AS role, current_setting('data_directory') AS dir, inet_server_port() AS port`;
  const expected = process.env.GITHUB_ACTIONS === "true" ? "/var/lib/postgresql/data" : `${process.cwd()}/node_modules/.lab/main`;
  if (!identity || identity.name !== "jata_foods_ci" || identity.role !== "ci" || identity.dir !== expected || identity.port !== 5432) {
    throw new Error("Not the disposable WhatsApp outbox test database");
  }
}

describe.skipIf(!enabled)("WhatsApp outbox collision isolation on disposable PostgreSQL", () => {
  beforeAll(async () => { await verifyDisposable(); verifiedDisposable = true; });
  afterAll(async () => {
    if (!verifiedDisposable) { await db.$disconnect(); return; }
    await verifyDisposable();
    await db.auditEvent.deleteMany({ where: { entityId: hash, action: "WHATSAPP_INBOUND_OPT_OUT" } });
    await db.whatsAppConversation.deleteMany({ where: { senderE164: { in: [stopped, prior, other] } } });
    await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: { in: [collision, otherId] } } });
    await db.idempotencyRecord.deleteMany({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(stopped) } });
    await db.outboxEvent.deleteMany({ where: { ...scope, aggregateId: hash } });
    await db.whatsAppWebhookReceipt.deleteMany({ where: { payloadHash: hash } });
    if (buyerId) {
      await db.messagingConsent.deleteMany({ where: { buyerId } });
      await db.buyerContact.deleteMany({ where: { buyerId } });
      await db.buyer.deleteMany({ where: { id: buyerId } });
    }
    await db.$disconnect();
  });

  it("preserves STOP, processes another sender, and retries then dead-letters a foreign ID collision", async () => {
    const buyer = await db.buyer.create({ data: { legalName: `Synthetic outbox ${run}`, businessType: "TEST", status: "ACTIVE",
      contacts: { create: { name: "Synthetic", phoneE164: stopped, isActive: true } },
      consents: { create: { channel: "WHATSAPP", address: stopped, status: "GRANTED", source: "TEST" } } } });
    buyerId = buyer.id;
    await db.whatsAppInboundMessage.create({ data: { providerMessageId: collision, fromE164: prior, kind: "text",
      text: "previous synthetic message", providerTimestamp: new Date(1795881600 * 1000) } });
    expect(await ingestVerifiedWhatsAppWebhook(db, input)).toBe("accepted");
    expect(await ingestVerifiedWhatsAppWebhook(db, input)).toBe("duplicate");
    expect(await db.messagingConsent.findFirstOrThrow({ where: { buyerId, channel: "WHATSAPP", address: stopped } })).toMatchObject({ status: "REVOKED" });
    expect(await db.idempotencyRecord.count({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(stopped) } })).toBe(1);
    const row = await db.outboxEvent.findFirstOrThrow({ where: { ...scope, aggregateId: hash } });
    const claimed = { id: row.id, ...scope, aggregateId: hash, payload: row.payload, attempts: 1, leaseToken: "synthetic-lease" };
    await expect(dispatchOutboxEvent(db, claimed)).rejects.toThrow("WHATSAPP_INBOUND_PROCESSING_FAILED");
    expect(await db.whatsAppInboundMessage.findUniqueOrThrow({ where: { providerMessageId: collision } }))
      .toMatchObject({ fromE164: prior, text: "previous synthetic message", processedAt: null, processError: null });
    expect(await db.whatsAppInboundMessage.findUniqueOrThrow({ where: { providerMessageId: otherId } })).toMatchObject({ processedAt: expect.any(Date) });
    expect(await db.whatsAppConversation.findUnique({ where: { senderE164: other } })).toMatchObject({ state: "HUMAN_HANDOFF" });
    expect(await db.whatsAppConversation.findUnique({ where: { senderE164: prior } })).toBeNull();

    await db.outboxEvent.update({ where: { id: row.id }, data: { attempts: 1, leaseToken: claimed.leaseToken, leaseExpiresAt: new Date(Date.now() + 60_000) } });
    expect(await failOutboxEvent(db, { id: row.id, leaseToken: claimed.leaseToken, scope, error: new Error("private synthetic failure") })).toBe("rescheduled");
    expect(await db.outboxEvent.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ processedAt: null, deadLetteredAt: null, lastError: "OUTBOX_PROCESSING_FAILED" });
    await db.outboxEvent.update({ where: { id: row.id }, data: { attempts: 8, leaseToken: claimed.leaseToken, leaseExpiresAt: new Date(Date.now() + 60_000) } });
    await expect(dispatchOutboxEvent(db, { ...claimed, attempts: 8 })).rejects.toThrow("WHATSAPP_INBOUND_PROCESSING_FAILED");
    expect(await failOutboxEvent(db, { id: row.id, leaseToken: claimed.leaseToken, scope, error: new Error("private synthetic failure") })).toBe("dead-lettered");
    expect(await db.outboxEvent.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ deadLetteredAt: expect.any(Date), lastError: "OUTBOX_PROCESSING_FAILED" });
    expect(await db.whatsAppInboundMessage.findUniqueOrThrow({ where: { providerMessageId: collision } })).toMatchObject({ processError: null, processedAt: null });
  });
});
