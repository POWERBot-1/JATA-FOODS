import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { getWhatsAppOperationsSample } from "./whatsapp-operations";

const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" &&
  process.env.DATABASE_URL === "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const run = `ops${Date.now()}`;
const hash = createHash("sha256").update(run).digest("hex");
const inboundId = `wamid.${run}.in`; const statusId = `wamid.${run}.out`;
let ownerId = ""; let sessionId = ""; let eventId = ""; let mfaAt: Date; let verifiedDisposable = false;
const extraSessionIds: string[] = [];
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
    await db.staffSession.deleteMany({ where: { id: { in: extraSessionIds } } });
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

  it("waits for a prior session revocation and refuses the sample without a view audit", async () => {
    const session = await db.staffSession.create({ data: { staffUserId: ownerId, tokenHash: createHash("sha256").update(`${run}-revocation-session`).digest("hex"),
      mfaVerifiedAt: mfaAt, expiresAt: new Date(Date.now() + 60_000) } });
    extraSessionIds.push(session.id);
    const makeDb = (name: string) => { const url = new URL(process.env.DATABASE_URL!); url.searchParams.set("application_name", name); return createDbClient(url.toString()); };
    const revokeDb = makeDb(`${run}-revocation`); const sampleName = `${run}-sample`; const sampleDb = makeDb(sampleName);
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: (pid: number) => void; const ready = new Promise<number>((resolve) => { acquired = resolve; });
    const revoking = revokeDb.$transaction(async (tx) => {
      await tx.staffSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
      const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      acquired(row.pid); await held;
    }, { timeout: 10_000 });
    let sampling: Promise<unknown> | undefined; let finished = false;
    try {
      const holderPid = await Promise.race([ready, revoking.then(() => { throw new Error("Revocation ended before the row lock was held"); })]);
      const auditCount = await db.auditEvent.count({ where: { actorId: ownerId, action: "WHATSAPP_OPERATIONS_VIEWED" } });
      sampling = getWhatsAppOperationsSample(sampleDb, { actorStaffUserId: ownerId, staffSessionId: session.id, mfaVerifiedAt: mfaAt })
        .then((value) => value, (error: unknown) => error).finally(() => { finished = true; });
      let blocked = false;
      for (let i = 0; i < 75; i += 1) {
        const rows = await db.$queryRaw<Array<{ pid: number }>>(Prisma.sql`
          SELECT actor.pid FROM pg_stat_activity actor
          WHERE actor.datname = current_database() AND actor.application_name = ${sampleName}
            AND actor.state = 'active' AND actor.wait_event_type = 'Lock'
            AND ${holderPid}::integer = ANY(pg_blocking_pids(actor.pid))
        `);
        if (rows.length === 1 && rows[0].pid !== holderPid) { blocked = true; break; }
        if (finished) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(blocked).toBe(true);
      release(); await revoking;
      expect(await sampling).toMatchObject({ message: "Operations unavailable" });
      expect(await db.auditEvent.count({ where: { actorId: ownerId, action: "WHATSAPP_OPERATIONS_VIEWED" } })).toBe(auditCount);
    } finally {
      release(); await Promise.allSettled([revoking, ...(sampling ? [sampling] : [])]);
      await Promise.all([revokeDb.$disconnect(), sampleDb.$disconnect()]);
    }
  }, 15_000);
});
