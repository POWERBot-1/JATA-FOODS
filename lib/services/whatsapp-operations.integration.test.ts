import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { getWhatsAppOperationsSample } from "./whatsapp-operations";

const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" &&
  process.env.DATABASE_URL === "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const run = `ops${Date.now()}`;
const hash = createHash("sha256").update(run).digest("hex");
const inboundId = `wamid.${run}.in`; const statusId = `wamid.${run}.out`;
let ownerId = ""; let sessionId = ""; let eventId = ""; let mfaAt: Date; let verifiedDisposable = false;
async function verifyDisposable() {
  const [identity] = await db.$queryRaw<Array<{ name: string; role: string; dir: string; port: number }>>`
    SELECT current_database() AS name, current_user AS role, current_setting('data_directory') AS dir, inet_server_port() AS port`;
  const expected = process.env.GITHUB_ACTIONS === "true" ? "/var/lib/postgresql/data" : `${process.cwd()}/node_modules/.lab/main`;
  if (!identity || identity.name !== "jata_foods_ci" || identity.role !== "ci" || identity.dir !== expected || identity.port !== 5432) throw new Error("Not the disposable operations test database");
}

describe.skipIf(!enabled)("approved-account operations sample on disposable PostgreSQL", () => {
  beforeAll(async () => {
    await verifyDisposable(); verifiedDisposable = true;
    mfaAt = new Date();
    const owner = await db.staffUser.create({ data: { email: `${run}@example.invalid`, displayName: "Synthetic owner", role: "OWNER", status: "ACTIVE", mfaEnforced: true,
      mfaCredential: { create: { encryptedSecret: "synthetic", encryptionKeyVersion: "test", verifiedAt: mfaAt, enabledAt: mfaAt } } } });
    ownerId = owner.id;
    const session = await db.staffSession.create({ data: { staffUserId: owner.id, tokenHash: createHash("sha256").update(`${run}-session`).digest("hex"),
      mfaVerifiedAt: mfaAt, expiresAt: new Date(mfaAt.getTime() + 60_000) } }); sessionId = session.id;
    const payload = { object: "whatsapp_business_account", entry: [{ id: "1577507910876637", changes: [{ field: "messages", value: {
      metadata: { phone_number_id: "1410689095470986", display_phone_number: "254724317010" },
      messages: [{ id: inboundId, from: "254700000001", timestamp: "1795881600", type: "text", text: { body: "STOP" } }],
      statuses: [{ id: statusId, recipient_id: "254700000001", timestamp: "1795881601", status: "delivered" }],
    } }] }] };
    // Future sample timestamp keeps this synthetic receipt within the bounded
    // sample even while other disposable suites run in parallel.
    await db.whatsAppWebhookReceipt.create({ data: { payloadHash: hash, payload, receivedAt: new Date("2099-01-01T00:00:00Z") } });
    const event = await db.outboxEvent.create({ data: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: hash, eventType: "whatsapp.webhook.received", payload,
      attempts: 8, deadLetteredAt: mfaAt, lastError: "OUTBOX_PROCESSING_FAILED" } }); eventId = event.id;
    await db.whatsAppInboundMessage.create({ data: { providerMessageId: inboundId, fromE164: "+254700000001", kind: "text", providerTimestamp: new Date(1795881600 * 1000), requestsOptOut: true, processedAt: mfaAt } });
    await db.whatsAppDeliveryStatusEvent.create({ data: { providerMessageId: statusId, recipientE164: "+254700000001", state: "delivered", providerTimestamp: new Date(1795881601 * 1000) } });
  });
  afterAll(async () => {
    if (!verifiedDisposable) { await db.$disconnect(); return; }
    await verifyDisposable();
    await db.auditEvent.deleteMany({ where: { actorId: ownerId, action: "WHATSAPP_OPERATIONS_VIEWED" } });
    await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: inboundId } });
    await db.whatsAppDeliveryStatusEvent.deleteMany({ where: { providerMessageId: statusId } });
    await db.outboxEvent.deleteMany({ where: { id: eventId } });
    await db.whatsAppWebhookReceipt.deleteMany({ where: { payloadHash: hash } });
    if (sessionId) await db.staffSession.deleteMany({ where: { id: sessionId } });
    if (ownerId) await db.staffUser.deleteMany({ where: { id: ownerId } });
    await db.$disconnect();
  });
  it("retrieves scoped records and audits the view without exposing message details", async () => {
    const principal = { actorStaffUserId: ownerId, staffSessionId: sessionId, mfaVerifiedAt: mfaAt };
    const sample = await getWhatsAppOperationsSample(db, principal);
    expect(sample.sample.scopedReceipts).toBeGreaterThanOrEqual(1);
    expect(sample.inbound.optOuts).toBeGreaterThanOrEqual(1);
    expect(sample.deliveryStatusEvents.delivered).toBeGreaterThanOrEqual(1);
    expect(sample.deadLetterEventIds).toContain(eventId);
    expect(sample.connection).toBe("UNKNOWN");
    expect(JSON.stringify(sample)).not.toContain(inboundId); expect(JSON.stringify(sample)).not.toContain("254700000001");
    expect(await db.auditEvent.count({ where: { actorId: ownerId, action: "WHATSAPP_OPERATIONS_VIEWED" } })).toBe(1);
  });
});
