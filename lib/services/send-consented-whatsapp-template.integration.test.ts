import { createHash, createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { ingestVerifiedWhatsAppWebhook } from "./whatsapp-webhook-ingest";
import { WHATSAPP_OPT_OUT_SCOPE, whatsAppOptOutKey } from "./whatsapp-consent";
import { processWhatsAppInboundMessage } from "./process-whatsapp-inbound-message";
import { dispatchOutboxEvent } from "./dispatch-outbox-event";
import { closeWhatsAppHandoff, getWhatsAppHandoff, listWhatsAppHandoffs } from "./whatsapp-handoff-owner";
import { acknowledgeUnhandledWhatsAppReceipt, getUnhandledWhatsAppReceipt, listUnhandledWhatsAppReceipts } from "./whatsapp-unhandled-owner";
import { getWhatsAppOutboundControl, lockWhatsAppOutboundForSend, setWhatsAppOutboundControl, WhatsAppControlError, WHATSAPP_CONTROL_SCOPE, WHATSAPP_CONTROL_KEY } from "./whatsapp-outbound-control";
import { sendConsentedWhatsAppTemplate, WHATSAPP_SEND_AUDIT_ACTION, WHATSAPP_SEND_IDEMPOTENCY_SCOPE, type SendInput } from "./send-consented-whatsapp-template";

// Replace only the configured business-number constant; all routing, ingestion,
// authorization, locking and persistence code under test is the real implementation.
vi.mock("../integrations/whatsapp/cloud-api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../integrations/whatsapp/cloud-api")>(),
  JATA_FOODS_WHATSAPP_NUMBER: "+12025550100",
}));

// This suite is for the explicitly configured disposable test database only.
// All HTTP calls use a fake fetch; no Meta account or customer is contacted.
const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" &&
  process.env.DATABASE_URL === "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const ENV = {
  WHATSAPP_PROVIDER: "meta_cloud_api", ENABLE_LIVE_WHATSAPP: "true", WHATSAPP_OUTBOUND_ENABLED: "true",
  WHATSAPP_ACCESS_TOKEN: "EAAG" + "x".repeat(100), WHATSAPP_PHONE_NUMBER_ID: "1410689095470986", WHATSAPP_BUSINESS_ACCOUNT_ID: "1577507910876637",
  WHATSAPP_CLOUD_API_VERSION: "v21.0", WHATSAPP_BUSINESS_PHONE_E164: "+12025550100", WHATSAPP_NUMBER_CURRENT_LOCATION: "cloud_api",
};
const run = `out${Date.now()}`;
const buyerIds: string[] = [];
const addresses: string[] = [];
const keys: string[] = [];
const receiptHashes: string[] = [];
const inboundIds: string[] = [];
const statusIds: string[] = [];
const conversationIds: string[] = [];
const additionalSessionIds: string[] = [];
let ownerId = "";
let sessionId = "";
let mfaAt: Date;
let sequence = 0;
let verifiedDisposable = false;
let ownsControlFixture = false;
async function verifyDisposable() {
  const [identity] = await db.$queryRaw<Array<{ name: string; role: string; dir: string; port: number }>>`
    SELECT current_database() AS name, current_user AS role, current_setting('data_directory') AS dir, inet_server_port() AS port`;
  const expected = process.env.GITHUB_ACTIONS === "true" ? "/var/lib/postgresql/data" : `${process.cwd()}/node_modules/.lab/main`;
  if (!identity || identity.name !== "jata_foods_ci" || identity.role !== "ci" || identity.dir !== expected || identity.port !== 5432) throw new Error("Not the disposable WhatsApp test database");
}

function key(): string { const value = `${run}-synthetic-intent-${sequence++}`; keys.push(value); return value; }
function address(): string {
  const suffix = String((Date.now() + sequence++ * 997) % 10_000_000).padStart(7, "0");
  const value = `+1555${suffix}`; addresses.push(value); return value;
}
function okFetch(providerMessageId = "wamid.syntheticIT") {
  return vi.fn().mockResolvedValue(new Response(JSON.stringify({ messages: [{ id: providerMessageId }] }), { status: 200 }));
}
async function buyerWith(to: string, consent: "GRANTED" | "REVOKED" | null, active = true) {
  const buyer = await db.buyer.create({ data: {
    legalName: `${run}-synthetic-${sequence++}`, businessType: "OUTBOUND_GATE", status: "ACTIVE",
    contacts: { create: { name: "Synthetic contact", phoneE164: to, isActive: active } },
    ...(consent ? { consents: { create: { channel: "WHATSAPP", address: to, status: consent, capturedAt: new Date(), source: "SYNTHETIC_TEST" } } } : {}),
  } });
  buyerIds.push(buyer.id); return buyer;
}
function input(buyerId: string, to: string, idempotencyKey = key()): SendInput {
  return { buyerId, to, templateName: "approved_template", languageCode: "en", idempotencyKey,
    actorStaffUserId: ownerId, staffSessionId: sessionId, mfaVerifiedAt: mfaAt };
}

async function additionalSession(label: string, expiresAt = new Date(Date.now() + 60_000), verifiedAt = mfaAt) {
  const session = await db.staffSession.create({ data: {
    staffUserId: ownerId, tokenHash: createHash("sha256").update(`${run}-${label}-${sequence++}`).digest("hex"),
    mfaVerifiedAt: verifiedAt, expiresAt,
  } });
  additionalSessionIds.push(session.id);
  return { actorStaffUserId: ownerId, staffSessionId: session.id, mfaVerifiedAt: verifiedAt };
}

async function syntheticHandoff(to: string) {
  const conversation = await db.whatsAppConversation.create({ data: { senderE164: to, state: "HUMAN_HANDOFF", handoffReason: "SYNTHETIC_REVIEW" } });
  conversationIds.push(conversation.id);
  return conversation;
}

async function syntheticReviewReceipt() {
  const hash = createHash("sha256").update(`${run}-synthetic-review-${sequence++}`).digest("hex");
  receiptHashes.push(hash);
  await db.whatsAppWebhookReceipt.create({ data: { payloadHash: hash, payload: { object: "whatsapp_business_account", entry: [{
    id: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID, changes: [{ field: "messages", value: {
      metadata: { phone_number_id: ENV.WHATSAPP_PHONE_NUMBER_ID, display_phone_number: "12025550100" }, statuses: [{}],
    } }],
  }] } } });
  // This is a flagged status, not an inbound blocker. The tests remove it even
  // on failure so unrelated sends do not depend on a synthetic pending review.
  await db.auditEvent.create({ data: { action: "WHATSAPP_UNHANDLED_WEBHOOK", entityType: "WhatsAppWebhookReceipt", entityId: hash,
    metadata: { inboundCount: 0, statusCount: 1 } } });
  return hash;
}

function namedDatabase(applicationName: string) {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("application_name", applicationName);
  return createDbClient(url.toString());
}

// Check the exact 64-bit advisory lock key and both uniquely named PostgreSQL
// backends. An unrelated active lock cannot make this race test pass.
async function lockHolder(key: string, applicationName: string, mode: "ExclusiveLock" | "ShareLock") {
  const rows = await db.$queryRaw<Array<{ pid: number }>>(Prisma.sql`
    WITH target AS (SELECT hashtextextended(${key}, 0) AS value)
    SELECT held.pid FROM pg_locks held
    JOIN pg_stat_activity actor ON actor.pid = held.pid CROSS JOIN target
    WHERE held.locktype = 'advisory' AND held.granted AND held.mode = ${mode}
      AND held.database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND held.objsubid = 1
      AND held.classid::bigint = ((target.value >> 32) & 4294967295::bigint)
      AND held.objid::bigint = (target.value & 4294967295::bigint)
      AND actor.application_name = ${applicationName}
  `);
  if (rows.length !== 1) throw new Error("Synthetic sender did not hold the expected advisory lock");
  return rows[0].pid;
}

async function waitForSpecificAdvisoryWait(key: string, waitingApplicationName: string, holderPid: number) {
  for (let i = 0; i < 75; i += 1) {
    const rows = await db.$queryRaw<Array<{ pid: number }>>(Prisma.sql`
      WITH target AS (SELECT hashtextextended(${key}, 0) AS value)
      SELECT waiting.pid FROM pg_locks waiting
      JOIN pg_stat_activity actor ON actor.pid = waiting.pid CROSS JOIN target
      WHERE waiting.locktype = 'advisory' AND NOT waiting.granted
        AND waiting.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND waiting.objsubid = 1
        AND waiting.classid::bigint = ((target.value >> 32) & 4294967295::bigint)
        AND waiting.objid::bigint = (target.value & 4294967295::bigint)
        AND actor.application_name = ${waitingApplicationName}
        AND actor.state = 'active' AND actor.wait_event_type = 'Lock'
        AND ${holderPid}::integer = ANY(pg_blocking_pids(waiting.pid))
    `);
    if (rows.length === 1 && rows[0].pid !== holderPid) return rows[0].pid;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error("The synthetic operation was not blocked by the intended advisory lock holder");
}

async function waitForSpecificTransactionBlock(waitingApplicationName: string, holderPid: number, finished: () => boolean) {
  for (let i = 0; i < 75; i += 1) {
    const rows = await db.$queryRaw<Array<{ pid: number }>>(Prisma.sql`
      SELECT actor.pid FROM pg_stat_activity actor
      WHERE actor.datname = current_database() AND actor.application_name = ${waitingApplicationName}
        AND actor.state = 'active' AND actor.wait_event_type = 'Lock'
        AND ${holderPid}::integer = ANY(pg_blocking_pids(actor.pid))
    `);
    if (rows.length === 1 && rows[0].pid !== holderPid) return;
    if (finished()) throw new Error("The synthetic operation completed before the intended transaction released its lock");
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error("The synthetic operation was not blocked by the intended transaction");
}

describe.skipIf(!enabled)("owner outbound sends on disposable PostgreSQL", () => {
  beforeAll(async () => {
    await verifyDisposable(); verifiedDisposable = true;
    if (await db.idempotencyRecord.findUnique({ where: { scope_key: { scope: WHATSAPP_CONTROL_SCOPE, key: WHATSAPP_CONTROL_KEY } } })) {
      throw new Error("The test control fixture is already in use");
    }
    mfaAt = new Date();
    const actor = await db.staffUser.create({ data: {
      email: `${run}@example.invalid`, displayName: "Synthetic Owner", role: "OWNER", status: "ACTIVE", mfaEnforced: true,
      mfaCredential: { create: { encryptedSecret: "synthetic-test-secret", encryptionKeyVersion: "test", verifiedAt: mfaAt, enabledAt: mfaAt } },
    } });
    ownerId = actor.id;
    const session = await db.staffSession.create({ data: {
      staffUserId: ownerId, tokenHash: createHash("sha256").update(run).digest("hex"), mfaVerifiedAt: mfaAt,
      expiresAt: new Date(mfaAt.getTime() + 60 * 60 * 1000), lastSeenAt: mfaAt,
    } });
    sessionId = session.id;
    await setWhatsAppOutboundControl(db, { actorStaffUserId: ownerId, staffSessionId: sessionId, mfaVerifiedAt: mfaAt },
      { state: "ACTIVE", reason: "CONTROLLED_ACTIVATION" });
    ownsControlFixture = true;
  });

  afterAll(async () => {
    if (!verifiedDisposable) { await db.$disconnect(); return; }
    await verifyDisposable();
    await db.auditEvent.deleteMany({ where: { action: "WHATSAPP_OUTBOUND_CONTROL_CHANGED", actorId: ownerId, entityId: WHATSAPP_CONTROL_KEY } });
    if (ownsControlFixture) await db.idempotencyRecord.deleteMany({ where: { scope: WHATSAPP_CONTROL_SCOPE, key: WHATSAPP_CONTROL_KEY } });
    await db.auditEvent.deleteMany({ where: { action: WHATSAPP_SEND_AUDIT_ACTION, entityId: { in: buyerIds } } });
    await db.auditEvent.deleteMany({ where: { action: "WHATSAPP_HANDOFF_CLOSED", entityId: { in: conversationIds } } });
    await db.auditEvent.deleteMany({ where: { actorId: ownerId, action: { in: ["WHATSAPP_HANDOFF_INDEX_VIEWED", "WHATSAPP_HANDOFF_DETAIL_VIEWED",
      "WHATSAPP_UNHANDLED_INDEX_VIEWED", "WHATSAPP_UNHANDLED_RECEIPT_VIEWED"] } } });
    await db.auditEvent.deleteMany({ where: { action: { in: ["WHATSAPP_UNHANDLED_WEBHOOK", "WHATSAPP_UNHANDLED_REVIEWED", "WHATSAPP_INBOUND_OPT_OUT"] }, entityId: { in: receiptHashes } } });
    await db.idempotencyRecord.deleteMany({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: { in: addresses.map(whatsAppOptOutKey) } } });
    await db.whatsAppConversation.deleteMany({ where: { senderE164: { in: addresses } } });
    await db.idempotencyRecord.deleteMany({ where: { scope: WHATSAPP_SEND_IDEMPOTENCY_SCOPE,
      key: { in: keys.map((value) => createHash("sha256").update(value).digest("hex")) } } });
    await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: { in: inboundIds } } });
    await db.whatsAppDeliveryStatusEvent.deleteMany({ where: { providerMessageId: { in: statusIds } } });
    await db.outboxEvent.deleteMany({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: { in: receiptHashes } } });
    await db.whatsAppWebhookReceipt.deleteMany({ where: { payloadHash: { in: receiptHashes } } });
    await db.messagingConsent.deleteMany({ where: { buyerId: { in: buyerIds } } });
    await db.buyerContact.deleteMany({ where: { buyerId: { in: buyerIds } } });
    await db.buyer.deleteMany({ where: { id: { in: buyerIds } } });
    await db.staffSession.deleteMany({ where: { id: { in: additionalSessionIds } } });
    if (sessionId) await db.staffSession.deleteMany({ where: { id: sessionId } });
    if (ownerId) await db.staffUser.deleteMany({ where: { id: ownerId } });
    await db.$disconnect();
  });

  it("audits owner pause, blocks sends and still persists an inbound STOP", async () => {
    const principal = { actorStaffUserId: ownerId, staffSessionId: sessionId, mfaVerifiedAt: mfaAt };
    try {
      expect(await setWhatsAppOutboundControl(db, principal, { state: "PAUSED", reason: "INCIDENT" })).toMatchObject({ state: "PAUSED", changed: true });
      const to = address(); const buyer = await buyerWith(to, "GRANTED"); const fetchImpl = okFetch();
      expect(await sendConsentedWhatsAppTemplate(db, input(buyer.id, to), { env: ENV, fetchImpl })).toMatchObject({ state: "DISABLED", reason: "OUTBOUND_PAUSED" });
      expect(fetchImpl).not.toHaveBeenCalled();
      const id = `wamid.synthetic-paused-stop-${run}`; inboundIds.push(id);
      const rawBody = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID,
        changes: [{ field: "messages", value: { metadata: { phone_number_id: ENV.WHATSAPP_PHONE_NUMBER_ID, display_phone_number: "12025550100" },
          messages: [{ id, from: to.slice(1), timestamp: "1795881700", type: "text", text: { body: "STOP" } }] } }] }] }));
      const secret = "synthetic-webhook-secret-at-least-32-bytes";
      receiptHashes.push(createHash("sha256").update(rawBody).digest("hex"));
      expect(await ingestVerifiedWhatsAppWebhook(db, { rawBody, signatureHeader: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"),
        appSecret: secret, businessPhoneE164: "+12025550100", phoneNumberId: ENV.WHATSAPP_PHONE_NUMBER_ID, wabaId: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID })).toBe("accepted");
      expect(await db.messagingConsent.findFirst({ where: { buyerId: buyer.id, channel: "WHATSAPP", address: to }, select: { status: true } }))
        .toMatchObject({ status: "REVOKED" });
      await db.staffUser.update({ where: { id: ownerId }, data: { role: "OPERATIONS" } });
      await expect(setWhatsAppOutboundControl(db, principal, { state: "ACTIVE", reason: "OTHER" })).rejects.toThrow("WhatsApp outbound control unavailable");
      await db.staffUser.update({ where: { id: ownerId }, data: { role: "OWNER" } });
      expect(await db.auditEvent.count({ where: { actorId: ownerId, action: "WHATSAPP_OUTBOUND_CONTROL_CHANGED", metadata: { path: ["state"], equals: "PAUSED" } } })).toBeGreaterThan(0);
    } finally {
      await db.staffUser.update({ where: { id: ownerId }, data: { role: "OWNER" } });
      await setWhatsAppOutboundControl(db, principal, { state: "ACTIVE", reason: "CONTROLLED_ACTIVATION" });
    }
  });

  it("orders a pause after an in-flight send and blocks later sends", async () => {
    const to = address(); const buyer = await buyerWith(to, "GRANTED");
    const principal = { actorStaffUserId: ownerId, staffSessionId: sessionId, mfaVerifiedAt: mfaAt };
    const senderName = `${run}-pause-sender`; const pauseName = `${run}-pause-owner`;
    const senderDb = namedDatabase(senderName); const pauseDb = namedDatabase(pauseName);
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void; const sendingStarted = new Promise<void>((resolve) => { started = resolve; });
    const fetchImpl = vi.fn(async () => { started(); await held; return new Response(JSON.stringify({ messages: [{ id: "wamid.pause-race" }] }), { status: 200 }); });
    let sending: Promise<unknown> | undefined; let pausing: Promise<unknown> | undefined;
    try {
      sending = sendConsentedWhatsAppTemplate(senderDb, input(buyer.id, to), { env: ENV, fetchImpl });
      expect(await Promise.race([sendingStarted.then(() => true), sending.then(() => false)])).toBe(true);
      const senderPid = await lockHolder("WHATSAPP_OUTBOUND_CONTROL_V1", senderName, "ShareLock");
      pausing = setWhatsAppOutboundControl(pauseDb, principal, { state: "PAUSED", reason: "INCIDENT" });
      try { await waitForSpecificAdvisoryWait("WHATSAPP_OUTBOUND_CONTROL_V1", pauseName, senderPid); } finally { release(); }
      expect(await sending).toMatchObject({ state: "SENT" });
      expect(await pausing).toMatchObject({ state: "PAUSED" });
      const laterFetch = okFetch();
      expect(await sendConsentedWhatsAppTemplate(db, input(buyer.id, to), { env: ENV, fetchImpl: laterFetch })).toMatchObject({ state: "DISABLED", reason: "OUTBOUND_PAUSED" });
      expect(laterFetch).not.toHaveBeenCalled();
    } finally {
      release(); await Promise.allSettled([sending, pausing].filter((p): p is Promise<unknown> => !!p));
      await setWhatsAppOutboundControl(db, principal, { state: "ACTIVE", reason: "CONTROLLED_ACTIVATION" });
      await senderDb.$disconnect(); await pauseDb.$disconnect();
    }
  }, 15_000);

  it.each(["session", "MFA"] as const)("rejects a control change when %s expires while waiting for the outbound lock", async (expiring) => {
    const holderName = `${run}-expiry-holder`; const controlName = `${run}-expiry-control`;
    const holderDb = namedDatabase(holderName); const controlDb = namedDatabase(controlName);
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: () => void; const ready = new Promise<void>((resolve) => { acquired = resolve; });
    const holding = holderDb.$transaction(async (tx) => {
      await lockWhatsAppOutboundForSend(tx); acquired(); await held;
    }, { timeout: 15_000 });
    let changing: Promise<unknown> | undefined;
    try {
      expect(await Promise.race([ready.then(() => true), holding.then(() => false, () => false)])).toBe(true);
      const holderPid = await lockHolder("WHATSAPP_OUTBOUND_CONTROL_V1", holderName, "ShareLock");
      const expiresAt = new Date(Date.now() + 6_000);
      // MFA remains recent for five minutes; backdate this disposable credential
      // so its challenge expires at the same deadline used for the session case.
      const verifiedAt = expiring === "MFA" ? new Date(expiresAt.getTime() - 5 * 60_000) : mfaAt;
      if (expiring === "MFA") await db.staffMfaCredential.update({ where: { staffUserId: ownerId }, data: { verifiedAt, enabledAt: verifiedAt } });
      const principal = await additionalSession(`control-${expiring}`, expiring === "session" ? expiresAt : new Date(Date.now() + 60_000), verifiedAt);
      expect(await getWhatsAppOutboundControl(db, principal)).toEqual({ state: "ACTIVE" });
      const auditCount = await db.auditEvent.count({ where: { action: "WHATSAPP_OUTBOUND_CONTROL_CHANGED", actorId: ownerId } });
      // Attach the rejection handler immediately: rejection is the expected outcome.
      changing = setWhatsAppOutboundControl(controlDb, principal, { state: "PAUSED", reason: "INCIDENT" })
        .then((value) => value, (error: unknown) => error);
      await waitForSpecificAdvisoryWait("WHATSAPP_OUTBOUND_CONTROL_V1", controlName, holderPid);
      expect(Date.now()).toBeLessThan(expiresAt.getTime());
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiresAt.getTime() - Date.now() + 50)));
      release(); await holding;
      expect(await changing).toBeInstanceOf(WhatsAppControlError);
      const control = await db.idempotencyRecord.findUniqueOrThrow({ where: { scope_key: { scope: WHATSAPP_CONTROL_SCOPE, key: WHATSAPP_CONTROL_KEY } } });
      expect(control.response).toEqual({ state: "ACTIVE" });
      expect(await db.auditEvent.count({ where: { action: "WHATSAPP_OUTBOUND_CONTROL_CHANGED", actorId: ownerId } })).toBe(auditCount);
    } finally {
      release(); await Promise.allSettled([holding, ...(changing ? [changing] : [])]);
      if (expiring === "MFA") await db.staffMfaCredential.update({ where: { staffUserId: ownerId }, data: { verifiedAt: mfaAt, enabledAt: mfaAt } });
      await setWhatsAppOutboundControl(db, { actorStaffUserId: ownerId, staffSessionId: sessionId, mfaVerifiedAt: mfaAt },
        { state: "ACTIVE", reason: "CONTROLLED_ACTIVATION" });
      await Promise.all([holderDb.$disconnect(), controlDb.$disconnect()]);
    }
  }, 20_000);

  it("rolls back a control change and audit if authorization expires during its writes", async () => {
    const principal = await additionalSession("control-late-expiry");
    const auditCount = await db.auditEvent.count({ where: { action: "WHATSAPP_OUTBOUND_CONTROL_CHANGED", actorId: ownerId } });
    const initial = new Date(); let checks = 0;
    const clock = () => ++checks < 3 ? initial : new Date(initial.getTime() + 60_000);
    await expect(setWhatsAppOutboundControl(db, principal, { state: "PAUSED", reason: "INCIDENT" }, clock)).rejects.toBeInstanceOf(WhatsAppControlError);
    expect(await getWhatsAppOutboundControl(db, principal)).toEqual({ state: "ACTIVE" });
    expect(await db.auditEvent.count({ where: { action: "WHATSAPP_OUTBOUND_CONTROL_CHANGED", actorId: ownerId } })).toBe(auditCount);
    checks = 0;
    const readClock = () => ++checks === 1 ? initial : new Date(initial.getTime() + 60_000);
    await expect(getWhatsAppOutboundControl(db, principal, readClock)).rejects.toBeInstanceOf(WhatsAppControlError);
  });

  it.each(["session", "owner role", "MFA credential"] as const)("orders an in-flight send before %s revocation and rejects later sends", async (revoked) => {
    const to = address(); const buyer = await buyerWith(to, "GRANTED"); const principal = await additionalSession(`send-${revoked}`);
    const senderName = `${run}-auth-sender`; const revokeName = `${run}-auth-revoke`;
    const senderDb = namedDatabase(senderName); const revokeDb = namedDatabase(revokeName);
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void; const ready = new Promise<void>((resolve) => { started = resolve; });
    const fetchImpl = vi.fn(async () => { started(); await held; return new Response(JSON.stringify({ messages: [{ id: "wamid.auth-race" }] }), { status: 200 }); });
    const sending = sendConsentedWhatsAppTemplate(senderDb, { ...input(buyer.id, to), ...principal }, { env: ENV, fetchImpl });
    let revoking: Promise<unknown> | undefined; let finished = false;
    try {
      expect(await Promise.race([ready.then(() => true), sending.then(() => false)])).toBe(true);
      const holderPid = await lockHolder("WHATSAPP_OUTBOUND_CONTROL_V1", senderName, "ShareLock");
      const update = revoked === "session"
        ? revokeDb.staffSession.update({ where: { id: principal.staffSessionId }, data: { revokedAt: new Date() } })
        : revoked === "owner role"
          ? revokeDb.staffUser.update({ where: { id: ownerId }, data: { role: "OPERATIONS" } })
          : revokeDb.staffMfaCredential.update({ where: { staffUserId: ownerId }, data: { enabledAt: null } });
      revoking = update.then(() => null, (error: unknown) => error).finally(() => { finished = true; });
      await waitForSpecificTransactionBlock(revokeName, holderPid, () => finished);
      release();
      expect(await sending).toMatchObject({ state: "SENT" });
      expect(await revoking).toBeNull();
      const later = okFetch();
      expect(await sendConsentedWhatsAppTemplate(db, { ...input(buyer.id, to), ...principal }, { env: ENV, fetchImpl: later }))
        .toMatchObject({ state: "REFUSED", reason: "AUTHORIZATION_DENIED" });
      expect(later).not.toHaveBeenCalled();
    } finally {
      release(); await Promise.allSettled([sending, ...(revoking ? [revoking] : [])]);
      if (revoked === "owner role") await db.staffUser.update({ where: { id: ownerId }, data: { role: "OWNER" } });
      if (revoked === "MFA credential") await db.staffMfaCredential.update({ where: { staffUserId: ownerId }, data: { enabledAt: mfaAt } });
      await Promise.all([senderDb.$disconnect(), revokeDb.$disconnect()]);
    }
  }, 15_000);

  it("observes a session revocation that locked first before attempting to send", async () => {
    const to = address(); const buyer = await buyerWith(to, "GRANTED"); const principal = await additionalSession("revoke-first");
    const revokeName = `${run}-first-revoke`; const senderName = `${run}-second-send`;
    const revokeDb = namedDatabase(revokeName); const senderDb = namedDatabase(senderName);
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: (pid: number) => void; const ready = new Promise<number>((resolve) => { acquired = resolve; });
    const revoking = revokeDb.$transaction(async (tx) => {
      await tx.staffSession.update({ where: { id: principal.staffSessionId }, data: { revokedAt: new Date() } });
      const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      acquired(row.pid); await held;
    }, { timeout: 10_000 });
    const fetchImpl = okFetch(); let finished = false; let sending: Promise<unknown> | undefined;
    try {
      const holderPid = await Promise.race([ready, revoking.then(() => { throw new Error("Revocation ended before the test lock was held"); })]);
      sending = sendConsentedWhatsAppTemplate(senderDb, { ...input(buyer.id, to), ...principal }, { env: ENV, fetchImpl })
        .finally(() => { finished = true; });
      await waitForSpecificTransactionBlock(senderName, holderPid, () => finished);
      expect(fetchImpl).not.toHaveBeenCalled();
      release(); await revoking;
      expect(await sending).toMatchObject({ state: "REFUSED", reason: "AUTHORIZATION_DENIED" });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      release(); await Promise.allSettled([revoking, ...(sending ? [sending] : [])]);
      await Promise.all([senderDb.$disconnect(), revokeDb.$disconnect()]);
    }
  }, 15_000);

  it("persists an append-only attempt and result with no recipient or token", async () => {
    const to = address(); const buyer = await buyerWith(to, "GRANTED"); const fetchImpl = okFetch();
    const intent = input(buyer.id, to);
    const result = await sendConsentedWhatsAppTemplate(db, intent, { env: ENV, fetchImpl });
    expect(result).toMatchObject({ state: "SENT", providerMessageId: "wamid.syntheticIT" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const audit = await db.auditEvent.findMany({ where: { action: WHATSAPP_SEND_AUDIT_ACTION, entityId: buyer.id }, orderBy: { createdAt: "asc" } });
    expect(audit).toHaveLength(2);
    expect(audit.map((a) => (a.metadata as { phase: string }).phase)).toEqual(["ATTEMPTED", "SENT"]);
    expect(JSON.stringify(audit)).not.toContain(ENV.WHATSAPP_ACCESS_TOKEN);
    expect(JSON.stringify(audit)).not.toContain(to);
    expect(JSON.stringify(audit)).not.toContain(intent.idempotencyKey);
  });

  it("correlates mocked outbound acceptance with durable delivered and read callbacks", async () => {
    const to = address(); const buyer = await buyerWith(to, "GRANTED");
    const providerId = `wamid.synthetic-status-${run}`; statusIds.push(providerId);
    const intent = input(buyer.id, to);
    const result = await sendConsentedWhatsAppTemplate(db, intent, { env: ENV, fetchImpl: okFetch(providerId) });
    expect(result).toMatchObject({ state: "SENT", providerMessageId: providerId });
    const rawBody = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID, changes: [{ field: "messages", value: {
      metadata: { phone_number_id: ENV.WHATSAPP_PHONE_NUMBER_ID, display_phone_number: "12025550100" },
      statuses: ["delivered", "read"].map((status, i) => ({ id: providerId, recipient_id: to.slice(1), timestamp: String(1795881700 + i), status })),
    } }] }] }));
    const secret = "synthetic-webhook-secret-at-least-32-bytes";
    const signatureHeader = "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
    receiptHashes.push(createHash("sha256").update(rawBody).digest("hex"));
    expect(await ingestVerifiedWhatsAppWebhook(db, { rawBody, signatureHeader, appSecret: secret,
      businessPhoneE164: "+12025550100", phoneNumberId: ENV.WHATSAPP_PHONE_NUMBER_ID, wabaId: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID })).toBe("accepted");
    const statuses = await db.whatsAppDeliveryStatusEvent.findMany({ where: { providerMessageId: providerId }, orderBy: { providerTimestamp: "asc" } });
    expect(statuses.map((status) => status.state)).toEqual(["delivered", "read"]);
    expect(statuses.every((status) => status.recipientE164 === to)).toBe(true);
    const record = await db.idempotencyRecord.findUniqueOrThrow({ where: { scope_key: {
      scope: WHATSAPP_SEND_IDEMPOTENCY_SCOPE, key: createHash("sha256").update(intent.idempotencyKey).digest("hex"),
    } } });
    expect(record.response).toMatchObject({ state: "SENT", providerMessageId: providerId });
    const audit = await db.auditEvent.findMany({ where: { action: WHATSAPP_SEND_AUDIT_ACTION, entityId: buyer.id } });
    expect(JSON.stringify(audit)).not.toContain(providerId);
  });

  it("blocks revoked consent, a different buyer's consent, and inactive contacts", async () => {
    const to = address(); const revoked = await buyerWith(to, "REVOKED"); const fetchImpl = okFetch();
    expect(await sendConsentedWhatsAppTemplate(db, input(revoked.id, to), { env: ENV, fetchImpl })).toMatchObject({ state: "REFUSED", reason: "CONSENT_NOT_GRANTED" });
    const to2 = address(); await buyerWith(to2, "GRANTED"); const other = await buyerWith(to2, null);
    expect(await sendConsentedWhatsAppTemplate(db, input(other.id, to2), { env: ENV, fetchImpl })).toMatchObject({ state: "REFUSED", reason: "CONSENT_NOT_GRANTED" });
    const to3 = address(); const inactive = await buyerWith(to3, "GRANTED", false);
    expect(await sendConsentedWhatsAppTemplate(db, input(inactive.id, to3), { env: ENV, fetchImpl })).toMatchObject({ state: "REFUSED", reason: "RECIPIENT_MISMATCH" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses an ambiguous shared phone even when one buyer has consent", async () => {
    const to = address(); const buyer = await buyerWith(to, "GRANTED"); await buyerWith(to, null);
    const fetchImpl = okFetch();
    expect(await sendConsentedWhatsAppTemplate(db, input(buyer.id, to), { env: ENV, fetchImpl })).toMatchObject({ state: "REFUSED", reason: "RECIPIENT_MISMATCH" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses a durable unique intent under concurrent duplicates and rejects a changed intent", async () => {
    const to = address(); const buyer = await buyerWith(to, "GRANTED"); const fetchImpl = okFetch(); const intent = input(buyer.id, to);
    const results = await Promise.all(Array.from({ length: 4 }, () => sendConsentedWhatsAppTemplate(db, intent, { env: ENV, fetchImpl })));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.state === "SENT" && !r.replayed)).toHaveLength(1);
    expect(results.every((r) => r.state === "SENT" || r.state === "IN_PROGRESS_OR_UNKNOWN")).toBe(true);
    const replay = await sendConsentedWhatsAppTemplate(db, intent, { env: ENV, fetchImpl });
    expect(replay).toMatchObject({ state: "SENT", replayed: true });
    expect(await sendConsentedWhatsAppTemplate(db, { ...intent, templateName: "different_template" }, { env: ENV, fetchImpl }))
      .toMatchObject({ state: "REFUSED", reason: "IDEMPOTENCY_CONFLICT" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rechecks session revocation after a real concurrent unique-intent conflict", async () => {
    const to = address(); const buyer = await buyerWith(to, "GRANTED"); const intentKey = key();
    const first = await additionalSession("unique-first"); const second = await additionalSession("unique-second");
    const holderName = `${run}-intent-held-${sequence++}`; const firstName = `${run}-intent-a-${sequence++}`; const secondName = `${run}-intent-b-${sequence++}`;
    const holderDb = namedDatabase(holderName); const firstDb = namedDatabase(firstName); const secondDb = namedDatabase(secondName);
    const conflicts: string[] = [];
    // Inject revocation only after PostgreSQL has actually rolled back the
    // losing claim, immediately before its uniqueness-conflict recovery.
    function revokeOnUniqueConflict(client: ReturnType<typeof namedDatabase>, staffSessionId: string) {
      return new Proxy(client, { get(target, property, receiver) {
        if (property !== "$transaction") return Reflect.get(target, property, receiver);
        return async (...args: unknown[]) => {
          try { return await Reflect.apply(target.$transaction, target, args); }
          catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
              conflicts.push(staffSessionId);
              await db.staffSession.update({ where: { id: staffSessionId }, data: { revokedAt: new Date() } });
            }
            throw error;
          }
        };
      } });
    }
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: () => void; const ready = new Promise<void>((resolve) => { acquired = resolve; });
    const holding = holderDb.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${to}, 0)) IS NULL`);
      acquired(); await held;
    }, { timeout: 10_000 });
    let sendingA: ReturnType<typeof sendConsentedWhatsAppTemplate> | undefined;
    let sendingB: ReturnType<typeof sendConsentedWhatsAppTemplate> | undefined;
    const fetchImpl = okFetch("wamid.synthetic-replay-race");
    try {
      expect(await Promise.race([ready.then(() => true), holding.then(() => false, () => false)])).toBe(true);
      const holderPid = await lockHolder(to, holderName, "ExclusiveLock");
      sendingA = sendConsentedWhatsAppTemplate(revokeOnUniqueConflict(firstDb, first.staffSessionId),
        { ...input(buyer.id, to, intentKey), ...first }, { env: ENV, fetchImpl });
      sendingB = sendConsentedWhatsAppTemplate(revokeOnUniqueConflict(secondDb, second.staffSessionId),
        { ...input(buyer.id, to, intentKey), ...second }, { env: ENV, fetchImpl });
      await Promise.all([waitForSpecificAdvisoryWait(to, firstName, holderPid), waitForSpecificAdvisoryWait(to, secondName, holderPid)]);
      release(); await holding;
      const results = await Promise.all([sendingA, sendingB]);
      expect(conflicts).toHaveLength(1);
      expect(results.filter((result) => result.state === "SENT")).toHaveLength(1);
      const refused = results.find((result) => result.state === "REFUSED");
      expect(refused).toMatchObject({ reason: "AUTHORIZATION_DENIED", auditEventId: null });
      expect(refused).not.toHaveProperty("providerMessageId");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect((await db.staffSession.findUniqueOrThrow({ where: { id: conflicts[0] } })).revokedAt).toBeInstanceOf(Date);
    } finally {
      release(); await Promise.allSettled([holding, ...(sendingA ? [sendingA] : []), ...(sendingB ? [sendingB] : [])]);
      await Promise.all([holderDb.$disconnect(), firstDb.$disconnect(), secondDb.$disconnect()]);
    }
  }, 15_000);

  it("keeps an unknown outcome durable and never resends the same intent", async () => {
    const to = address(); const buyer = await buyerWith(to, "GRANTED"); const intent = input(buyer.id, to);
    const fetchImpl = vi.fn().mockRejectedValue(new Error("synthetic network failure"));
    expect(await sendConsentedWhatsAppTemplate(db, intent, { env: ENV, fetchImpl })).toMatchObject({ state: "FAILED", kind: "UNKNOWN" });
    expect(await sendConsentedWhatsAppTemplate(db, intent, { env: ENV, fetchImpl })).toMatchObject({ state: "FAILED", kind: "UNKNOWN", replayed: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const audit = await db.auditEvent.findMany({ where: { action: WHATSAPP_SEND_AUDIT_ACTION, entityId: buyer.id } });
    expect(audit.some((a) => (a.metadata as { phase: string }).phase === "UNKNOWN")).toBe(true);
  });

  it("preserves an unknown sender's STOP even if a contact is created later", async () => {
    const to = address(); const id = `wamid.synthetic-unknown-stop-${run}`; inboundIds.push(id);
    const rawBody = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID, changes: [{ field: "messages", value: {
      metadata: { phone_number_id: ENV.WHATSAPP_PHONE_NUMBER_ID, display_phone_number: "12025550100" },
      messages: [{ id, from: to.slice(1), timestamp: "1795881700", type: "text", text: { body: "STOP" } }],
    } }] }] }));
    receiptHashes.push(createHash("sha256").update(rawBody).digest("hex"));
    const secret = "synthetic-webhook-secret-at-least-32-bytes";
    expect(await ingestVerifiedWhatsAppWebhook(db, { rawBody,
      signatureHeader: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"),
      appSecret: secret, businessPhoneE164: "+12025550100", phoneNumberId: ENV.WHATSAPP_PHONE_NUMBER_ID, wabaId: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID,
    })).toBe("accepted");
    const buyer = await buyerWith(to, "GRANTED"); const fetchImpl = okFetch();
    expect(await sendConsentedWhatsAppTemplate(db, input(buyer.id, to), { env: ENV, fetchImpl }))
      .toMatchObject({ state: "REFUSED", reason: "CONSENT_NOT_GRANTED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("durably suppresses malformed STOP from an unknown address, including after review and a later mistaken grant", async () => {
    const to = address();
    const secret = "synthetic-webhook-secret-at-least-32-bytes";
    const makeBody = (nonce: string) => Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{
      id: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID, changes: [{ field: "messages", value: {
        metadata: { phone_number_id: ENV.WHATSAPP_PHONE_NUMBER_ID, display_phone_number: "12025550100" },
        messages: [
          { id: `wamid.bad-time-${run}`, from: to.slice(1), timestamp: "bad", type: "text", text: { body: "STOP" } },
          { from: to.slice(1), timestamp: "1795881700", type: "text", text: { body: "unsubscribe" } },
        ], test_nonce: nonce,
      } }],
    }] }));
    const ingest = (rawBody: Buffer) => {
      receiptHashes.push(createHash("sha256").update(rawBody).digest("hex"));
      return ingestVerifiedWhatsAppWebhook(db, { rawBody,
        signatureHeader: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"),
        appSecret: secret, businessPhoneE164: "+12025550100", phoneNumberId: ENV.WHATSAPP_PHONE_NUMBER_ID,
        wabaId: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID });
    };
    const body = makeBody("first");
    const hash = createHash("sha256").update(body).digest("hex");
    const results = await Promise.all([ingest(body), ingest(body), ingest(body)]);
    expect(results.filter((result) => result === "accepted")).toHaveLength(1);
    expect(results.filter((result) => result === "duplicate")).toHaveLength(2);
    expect(await db.idempotencyRecord.count({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(to) } })).toBe(1);
    expect(await db.whatsAppInboundMessage.count({ where: { providerMessageId: `wamid.bad-time-${run}` } })).toBe(0);
    const audit = await db.auditEvent.findMany({ where: { action: "WHATSAPP_INBOUND_OPT_OUT", entityId: hash } });
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata).toMatchObject({ addressCount: 1, malformedAddressCount: 1 });
    expect(JSON.stringify(audit)).not.toContain(to);

    // After the owner resolves the unhandled events, a bad later grant still
    // cannot reactivate this address or authorize an inbound conversation.
    const buyer = await buyerWith(to, "GRANTED");
    const principal = { actorStaffUserId: ownerId, staffSessionId: sessionId, mfaVerifiedAt: mfaAt };
    expect(await acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true, [to, to])).toMatchObject({ reviewed: true });
    await db.messagingConsent.updateMany({ where: { buyerId: buyer.id, channel: "WHATSAPP", address: to }, data: { status: "GRANTED" } });
    const fetchImpl = okFetch();
    expect(await sendConsentedWhatsAppTemplate(db, input(buyer.id, to), { env: ENV, fetchImpl }))
      .toMatchObject({ state: "REFUSED", reason: "CONSENT_NOT_GRANTED" });
    expect(fetchImpl).not.toHaveBeenCalled();
    const normalId = `wamid.after-malformed-stop-${run}`; inboundIds.push(normalId);
    await db.whatsAppInboundMessage.create({ data: { providerMessageId: normalId, fromE164: to, kind: "text", text: "hello", providerTimestamp: new Date() } });
    expect(await processWhatsAppInboundMessage(db, { providerMessageId: normalId }))
      .toMatchObject({ outcome: "handoff", reason: "WHATSAPP_CONSENT_NOT_GRANTED_OR_REVOKED" });

    const retry = makeBody("different-envelope");
    expect(await ingest(retry)).toBe("accepted");
    expect(await db.idempotencyRecord.count({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(to) } })).toBe(1);
    expect(await db.messagingConsent.findFirstOrThrow({ where: { buyerId: buyer.id, channel: "WHATSAPP", address: to } }))
      .toMatchObject({ status: "REVOKED" });
    const retryHash = createHash("sha256").update(retry).digest("hex");
    expect(await acknowledgeUnhandledWhatsAppReceipt(db, principal, retryHash, true, [to, to])).toMatchObject({ reviewed: true });
  });

  it("isolates mixed callbacks, immediately revokes every scoped STOP and continues safe worker processing", async () => {
    const stopped = address(); const malformed = address(); const unsafe = address(); const untouched = address();
    const buyers = await Promise.all([stopped, malformed, unsafe, untouched].map((to) => buyerWith(to, "GRANTED")));
    const normalId = `wamid.mixed-normal-${run}`;
    const stopId = `wamid.mixed-stop-${run}`;
    const unaffectedId = `wamid.mixed-unaffected-${run}`;
    const deliveredId = `wamid.mixed-delivered-${run}`;
    inboundIds.push(normalId, stopId, unaffectedId); statusIds.push(deliveredId);
    const metadata = { phone_number_id: ENV.WHATSAPP_PHONE_NUMBER_ID, display_phone_number: "12025550100" };
    const msg = (id: string, to: string, text: string, timestamp = "1795881700") => ({ id, from: to.slice(1), timestamp, type: "text", text: { body: text } });
    const foreignStop = msg(`wamid.foreign-${run}`, untouched, "STOP");
    const rawBody = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{
      id: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID, changes: [
        { field: "history", value: { metadata, private: "scoped-review-content" } },
        { field: "smb_message_echoes", value: { private: "unscoped-private-content" } },
        { field: "messages", value: { metadata, messages: [
          msg(normalId, stopped, "hello"), msg(stopId, stopped, "STOP"),
          msg(`wamid.bad-clock-${run}`, malformed, "STOP", "invalid"),
          msg(`wamid.invalid\u0000id-${run}`, unsafe, "unsubscribe"),
          msg(unaffectedId, untouched, "hello"),
        ], statuses: [{ id: deliveredId, recipient_id: untouched.slice(1), timestamp: "1795881701", status: "delivered" }] } },
        { field: "messages", value: { metadata: { phone_number_id: "999999999999999", display_phone_number: "12025550101" },
          messages: [foreignStop], private: "foreign-phone-private" } },
      ],
    }, { id: "999999999999999", changes: [{ field: "messages", value: { metadata, messages: [foreignStop], private: "foreign-waba-private" } }] }] }));
    const hash = createHash("sha256").update(rawBody).digest("hex"); receiptHashes.push(hash);
    const secret = "synthetic-webhook-secret-at-least-32-bytes";
    const webhook = { rawBody, signatureHeader: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"),
      appSecret: secret, businessPhoneE164: "+12025550100", phoneNumberId: ENV.WHATSAPP_PHONE_NUMBER_ID, wabaId: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID };
    try {
      const results = await Promise.all([ingestVerifiedWhatsAppWebhook(db, webhook), ingestVerifiedWhatsAppWebhook(db, webhook), ingestVerifiedWhatsAppWebhook(db, webhook)]);
      expect(results.filter((result) => result === "accepted")).toHaveLength(1);
      expect(results.filter((result) => result === "duplicate")).toHaveLength(2);
      for (const to of [stopped, malformed, unsafe]) {
        expect(await db.idempotencyRecord.count({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(to) } })).toBe(1);
        expect(await db.messagingConsent.findFirstOrThrow({ where: { channel: "WHATSAPP", address: to } })).toMatchObject({ status: "REVOKED" });
      }
      expect(await db.idempotencyRecord.count({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(untouched) } })).toBe(0);
      expect(await db.messagingConsent.findFirstOrThrow({ where: { buyerId: buyers[3].id, channel: "WHATSAPP", address: untouched } })).toMatchObject({ status: "GRANTED" });
      expect(await db.whatsAppInboundMessage.count({ where: { providerMessageId: { in: [normalId, stopId, unaffectedId] } } })).toBe(3);
      expect(await db.whatsAppInboundMessage.count({ where: { providerMessageId: foreignStop.id } })).toBe(0);
      expect(await db.whatsAppDeliveryStatusEvent.count({ where: { providerMessageId: deliveredId, state: "delivered" } })).toBe(1);
      const receipt = await db.whatsAppWebhookReceipt.findUniqueOrThrow({ where: { payloadHash: hash } });
      const projection = JSON.stringify(receipt.payload);
      expect(projection).toContain("scoped-review-content");
      expect(projection).not.toContain("unscoped-private-content");
      expect(projection).not.toContain("foreign-phone-private");
      expect(projection).not.toContain("foreign-waba-private");
      expect(projection).not.toContain("\\u0000");
      const audit = await db.auditEvent.findFirstOrThrow({ where: { action: "WHATSAPP_UNHANDLED_WEBHOOK", entityId: hash } });
      expect(audit.metadata).toMatchObject({ unsupportedScopedCount: 1, unscopedCount: 1, foreignCount: 2, sanitizedCount: 1 });
      expect(JSON.stringify(audit.metadata)).not.toContain(stopped);

      const fetchImpl = okFetch();
      expect(await sendConsentedWhatsAppTemplate(db, input(buyers[3].id, untouched), { env: ENV, fetchImpl }))
        .toMatchObject({ state: "REFUSED", reason: "UNHANDLED_INBOUND_REQUIRES_REVIEW" });
      expect(fetchImpl).not.toHaveBeenCalled();
      const outbox = await db.outboxEvent.findFirstOrThrow({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: hash } });
      expect(outbox.payload).toEqual({ receiptHash: hash });
      await expect(dispatchOutboxEvent(db, { id: outbox.id, aggregateType: outbox.aggregateType, aggregateId: outbox.aggregateId,
        eventType: outbox.eventType, payload: outbox.payload, attempts: 1, leaseToken: "synthetic" })).resolves.toBe("acknowledged");
      expect(await db.whatsAppInboundMessage.count({ where: { providerMessageId: { in: [normalId, stopId, unaffectedId] }, processedAt: { not: null } } })).toBe(3);
      expect(await db.whatsAppConversation.findUniqueOrThrow({ where: { senderE164: stopped } }))
        .toMatchObject({ state: "HUMAN_HANDOFF", handoffReason: "WHATSAPP_CONSENT_NOT_GRANTED_OR_REVOKED" });
      expect(await db.whatsAppConversation.findUniqueOrThrow({ where: { senderE164: untouched } }))
        .toMatchObject({ state: "HUMAN_HANDOFF", handoffReason: "BUYER_AUTHORITY_UNAVAILABLE" });
      const principal = { actorStaffUserId: ownerId, staffSessionId: sessionId, mfaVerifiedAt: mfaAt };
      await expect(acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true, [malformed, unsafe])).rejects.toThrow("WhatsApp review unavailable");
      expect(await acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true, [malformed, unsafe], true)).toMatchObject({ reviewed: true });
      expect(await sendConsentedWhatsAppTemplate(db, input(buyers[3].id, untouched), { env: ENV, fetchImpl })).toMatchObject({ state: "SENT" });
      for (let i = 0; i < 3; i += 1) {
        expect(await sendConsentedWhatsAppTemplate(db, input(buyers[i].id, [stopped, malformed, unsafe][i]), { env: ENV, fetchImpl }))
          .toMatchObject({ state: "REFUSED", reason: "CONSENT_NOT_GRANTED" });
      }
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      // The fixture is disposable; do not leave a global review blocker after a failed assertion.
      await db.auditEvent.deleteMany({ where: { entityId: hash, action: "WHATSAPP_UNHANDLED_WEBHOOK" } });
    }
  });

  it("retains missing-phone business-scoped identities for owner review without guessing an address", async () => {
    const to = address(); const buyer = await buyerWith(to, "GRANTED");
    const id = `wamid.synthetic-bsuid-${run}`; inboundIds.push(id);
    const rawBody = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID, changes: [{ field: "messages", value: {
      metadata: { phone_number_id: ENV.WHATSAPP_PHONE_NUMBER_ID, display_phone_number: "12025550100" },
      messages: [{ id, from_user_id: "synthetic-scoped-user", timestamp: "1795881700", type: "text", text: { body: "synthetic private message" } }],
    } }] }] }));
    const hash = createHash("sha256").update(rawBody).digest("hex"); receiptHashes.push(hash);
    const secret = "synthetic-webhook-secret-at-least-32-bytes";
    const payload = { rawBody, signatureHeader: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"),
      appSecret: secret, businessPhoneE164: "+12025550100", phoneNumberId: ENV.WHATSAPP_PHONE_NUMBER_ID, wabaId: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID };
    expect(await ingestVerifiedWhatsAppWebhook(db, payload)).toBe("accepted");
    expect(await ingestVerifiedWhatsAppWebhook(db, payload)).toBe("duplicate");
    expect(await db.whatsAppInboundMessage.count({ where: { providerMessageId: id } })).toBe(0);
    const audit = await db.auditEvent.findMany({ where: { action: "WHATSAPP_UNHANDLED_WEBHOOK", entityId: hash } });
    expect(audit).toHaveLength(1); expect(audit[0].metadata).toMatchObject({ inboundCount: 1, statusCount: 0 });
    expect(JSON.stringify(audit)).not.toContain("synthetic-scoped-user");
    expect(JSON.stringify(audit)).not.toContain("synthetic private message");
    const principal = { actorStaffUserId: ownerId, staffSessionId: sessionId, mfaVerifiedAt: mfaAt };
    expect((await listUnhandledWhatsAppReceipts(db, principal)).some((row) => row.entityId === hash)).toBe(true);
    expect((await getUnhandledWhatsAppReceipt(db, principal, hash)).payload).toEqual(JSON.parse(rawBody.toString()));
    // Unknown identity could be a STOP: no recipient may be sent to until the owner resolves it.
    const fetchImpl = okFetch();
    expect(await sendConsentedWhatsAppTemplate(db, input(buyer.id, to), { env: ENV, fetchImpl }))
      .toMatchObject({ state: "REFUSED", reason: "UNHANDLED_INBOUND_REQUIRES_REVIEW" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true)).toMatchObject({ reviewed: true, replayed: false });
    expect(await acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true)).toMatchObject({ reviewed: true, replayed: true });
    expect(await sendConsentedWhatsAppTemplate(db, input(buyer.id, to), { env: ENV, fetchImpl })).toMatchObject({ state: "SENT" });
  });

  it("requires a reviewed identity and atomically revokes consent before clearing an unhandled STOP", async () => {
    const to = address(); const buyer = await buyerWith(to, "GRANTED");
    const id = `wamid.synthetic-unhandled-stop-${run}`; inboundIds.push(id);
    const rawBody = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID, changes: [{ field: "messages", value: {
      metadata: { phone_number_id: ENV.WHATSAPP_PHONE_NUMBER_ID, display_phone_number: "12025550100" },
      messages: [{ id, from_user_id: "US.synthetic", timestamp: "1795881700", type: "text", text: { body: "STOP" } }],
    } }] }] }));
    const hash = createHash("sha256").update(rawBody).digest("hex"); receiptHashes.push(hash);
    const secret = "synthetic-webhook-secret-at-least-32-bytes";
    const principal = { actorStaffUserId: ownerId, staffSessionId: sessionId, mfaVerifiedAt: mfaAt };
    try {
      expect(await ingestVerifiedWhatsAppWebhook(db, { rawBody,
        signatureHeader: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"),
        appSecret: secret, businessPhoneE164: "+12025550100", phoneNumberId: ENV.WHATSAPP_PHONE_NUMBER_ID, wabaId: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID,
      })).toBe("accepted");
      const fetchImpl = okFetch();
      expect(await sendConsentedWhatsAppTemplate(db, input(buyer.id, to), { env: ENV, fetchImpl }))
        .toMatchObject({ state: "REFUSED", reason: "UNHANDLED_INBOUND_REQUIRES_REVIEW" });
      await expect(acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true)).rejects.toThrow("WhatsApp review unavailable");
      await expect(acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true, ["+12025550199"]))
        .rejects.toThrow("WhatsApp review unavailable");
      expect(await db.auditEvent.count({ where: { action: "WHATSAPP_UNHANDLED_REVIEWED", entityId: hash } })).toBe(0);
      expect(await acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true, [to])).toMatchObject({ reviewed: true, replayed: false });
      expect(await db.messagingConsent.findUniqueOrThrow({ where: { buyerId_channel_address: { buyerId: buyer.id, channel: "WHATSAPP", address: to } } }))
        .toMatchObject({ status: "REVOKED", source: "WHATSAPP_OWNER_REVIEW_OPT_OUT" });
      expect(await sendConsentedWhatsAppTemplate(db, input(buyer.id, to), { env: ENV, fetchImpl }))
        .toMatchObject({ state: "REFUSED", reason: "CONSENT_NOT_GRANTED" });
      expect(fetchImpl).not.toHaveBeenCalled();
      const audits = await db.auditEvent.findMany({ where: { entityId: hash } });
      expect(JSON.stringify(audits)).not.toContain(to);
      expect(JSON.stringify(audits)).not.toContain("US.synthetic");
    } finally {
      // This file only runs on the exact disposable CI fixture, before its
      // append-only guard is installed. Do not leave a blocker for later tests.
      await db.auditEvent.deleteMany({ where: { entityId: hash, action: { in: ["WHATSAPP_UNHANDLED_WEBHOOK", "WHATSAPP_UNHANDLED_REVIEWED"] } } });
    }
  });

  it("orders a phone-less inbound behind the specific in-flight send and blocks the next one", async () => {
    const to = address(); const buyer = await buyerWith(to, "GRANTED");
    const senderName = `jata_unknown_send_${run}`; const webhookName = `jata_unknown_in_${run}`;
    const senderDb = namedDatabase(senderName); const webhookDb = namedDatabase(webhookName);
    let release!: () => void; let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const fetchImpl = vi.fn(async () => { started(); await wait; return new Response(JSON.stringify({ messages: [{ id: "wamid.synthetic-unknown-race" }] }), { status: 200 }); });
    const sending = sendConsentedWhatsAppTemplate(senderDb, input(buyer.id, to), { env: ENV, fetchImpl });
    let webhook: Promise<"accepted" | "duplicate"> | undefined;
    const id = `wamid.synthetic-unknown-race-${run}`; inboundIds.push(id);
    const rawBody = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID, changes: [{ field: "messages", value: {
      metadata: { phone_number_id: ENV.WHATSAPP_PHONE_NUMBER_ID, display_phone_number: "12025550100" },
      messages: [{ id, from_user_id: "US.synthetic-race", timestamp: "1795881700", type: "text", text: { body: "synthetic" } }],
    } }] }] }));
    const hash = createHash("sha256").update(rawBody).digest("hex"); receiptHashes.push(hash);
    const secret = "synthetic-webhook-secret-at-least-32-bytes";
    try {
      const began = await Promise.race([entered.then(() => true), sending.then(() => false)]);
      expect(began).toBe(true);
      const senderPid = await lockHolder("WHATSAPP_UNHANDLED_INBOUND_V1", senderName, "ShareLock");
      webhook = ingestVerifiedWhatsAppWebhook(webhookDb, { rawBody,
        signatureHeader: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"),
        appSecret: secret, businessPhoneE164: "+12025550100", phoneNumberId: ENV.WHATSAPP_PHONE_NUMBER_ID, wabaId: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID,
      });
      try { await waitForSpecificAdvisoryWait("WHATSAPP_UNHANDLED_INBOUND_V1", webhookName, senderPid); } finally { release(); }
      expect(await sending).toMatchObject({ state: "SENT" });
      expect(await webhook).toBe("accepted");
      const later = okFetch();
      expect(await sendConsentedWhatsAppTemplate(db, input(buyer.id, to), { env: ENV, fetchImpl: later }))
        .toMatchObject({ state: "REFUSED", reason: "UNHANDLED_INBOUND_REQUIRES_REVIEW" });
      expect(later).not.toHaveBeenCalled();
      const principal = { actorStaffUserId: ownerId, staffSessionId: sessionId, mfaVerifiedAt: mfaAt };
      expect(await acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true)).toMatchObject({ reviewed: true });
    } finally {
      release();
      await Promise.allSettled([sending, ...(webhook ? [webhook] : [])]);
      await db.auditEvent.deleteMany({ where: { entityId: hash, action: { in: ["WHATSAPP_UNHANDLED_WEBHOOK", "WHATSAPP_UNHANDLED_REVIEWED"] } } });
      await Promise.all([senderDb.$disconnect(), webhookDb.$disconnect()]);
    }
  }, 15_000);

  it("lets only a verified owner review and close a handoff without enabling automation", async () => {
    const to = address(); const id = `wamid.synthetic-handoff-${run}`; inboundIds.push(id);
    await db.whatsAppInboundMessage.create({ data: {
      providerMessageId: id, fromE164: to, kind: "unsupported", providerTimestamp: new Date(),
    } });
    expect(await processWhatsAppInboundMessage(db, { providerMessageId: id })).toMatchObject({ outcome: "handoff", reason: "UNSUPPORTED_MESSAGE_TYPE" });
    const conversation = await db.whatsAppConversation.findUniqueOrThrow({ where: { senderE164: to } });
    conversationIds.push(conversation.id);
    const principal = { actorStaffUserId: ownerId, staffSessionId: sessionId, mfaVerifiedAt: mfaAt };
    expect((await listWhatsAppHandoffs(db, principal)).some((row) => row.id === conversation.id)).toBe(true);
    expect((await getWhatsAppHandoff(db, principal, conversation.id)).messages).toHaveLength(1);
    expect(await closeWhatsAppHandoff(db, principal, conversation.id)).toMatchObject({ state: "CLOSED" });
    await expect(closeWhatsAppHandoff(db, principal, conversation.id)).rejects.toThrow("WhatsApp handoff unavailable");
    const audit = await db.auditEvent.findMany({ where: { action: "WHATSAPP_HANDOFF_CLOSED", entityId: conversation.id } });
    expect(audit).toHaveLength(1); expect(JSON.stringify(audit)).not.toContain(to);

    const nextId = `wamid.synthetic-handoff-next-${run}`; inboundIds.push(nextId);
    await db.whatsAppInboundMessage.create({ data: { providerMessageId: nextId, fromE164: to, kind: "text", text: "synthetic", providerTimestamp: new Date() } });
    expect(await processWhatsAppInboundMessage(db, { providerMessageId: nextId })).toMatchObject({ outcome: "handoff" });
    expect((await db.whatsAppConversation.findUniqueOrThrow({ where: { id: conversation.id } })).state).toBe("HUMAN_HANDOFF");
  });

  it.each([
    ["handoff", "session"], ["handoff", "owner role"], ["handoff", "MFA credential"],
    ["review", "session"], ["review", "owner role"], ["review", "MFA credential"],
  ] as const)("refuses %s when %s revocation acquired its row first", async (operation, revoked) => {
    const to = address(); const principal = await additionalSession(`owner-${operation}-${revoked}`);
    const conversation = operation === "handoff" ? await syntheticHandoff(to) : null;
    const hash = operation === "review" ? await syntheticReviewReceipt() : "";
    const revokeName = `${run}-first-${sequence++}`; const opName = `${run}-second-${sequence++}`;
    const revokeDb = namedDatabase(revokeName); const opDb = namedDatabase(opName);
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: (pid: number) => void; const ready = new Promise<number>((resolve) => { acquired = resolve; });
    const revoking = revokeDb.$transaction(async (tx) => {
      if (revoked === "session") await tx.staffSession.update({ where: { id: principal.staffSessionId }, data: { revokedAt: new Date() } });
      else if (revoked === "owner role") await tx.staffUser.update({ where: { id: ownerId }, data: { role: "OPERATIONS" } });
      else await tx.staffMfaCredential.update({ where: { staffUserId: ownerId }, data: { enabledAt: null } });
      const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      acquired(row.pid); await held;
    }, { timeout: 10_000 });
    let acting: Promise<unknown> | undefined; let finished = false;
    try {
      const holderPid = await Promise.race([ready, revoking.then(() => { throw new Error("Revocation did not hold its row"); })]);
      const action = operation === "handoff" ? closeWhatsAppHandoff(opDb, principal, conversation!.id)
        : acknowledgeUnhandledWhatsAppReceipt(opDb, principal, hash, true);
      acting = action.then((value) => value, (error: unknown) => error).finally(() => { finished = true; });
      await waitForSpecificTransactionBlock(opName, holderPid, () => finished);
      release(); await revoking;
      expect(await acting).toMatchObject({ message: operation === "handoff" ? "WhatsApp handoff unavailable" : "WhatsApp review unavailable" });
      if (conversation) {
        expect((await db.whatsAppConversation.findUniqueOrThrow({ where: { id: conversation.id } })).state).toBe("HUMAN_HANDOFF");
        expect(await db.auditEvent.count({ where: { action: "WHATSAPP_HANDOFF_CLOSED", entityId: conversation.id } })).toBe(0);
      } else {
        expect(await db.auditEvent.count({ where: { action: "WHATSAPP_UNHANDLED_REVIEWED", entityId: hash } })).toBe(0);
      }
    } finally {
      release(); await Promise.allSettled([revoking, ...(acting ? [acting] : [])]);
      if (revoked === "owner role") await db.staffUser.update({ where: { id: ownerId }, data: { role: "OWNER" } });
      if (revoked === "MFA credential") await db.staffMfaCredential.update({ where: { staffUserId: ownerId }, data: { enabledAt: mfaAt } });
      if (hash) await db.auditEvent.deleteMany({ where: { action: "WHATSAPP_UNHANDLED_WEBHOOK", entityId: hash } });
      await Promise.all([revokeDb.$disconnect(), opDb.$disconnect()]);
    }
  }, 15_000);

  it("orders a handoff closure before a later session revocation that waits on its owner row", async () => {
    const to = address(); const conversation = await syntheticHandoff(to); const principal = await additionalSession("handoff-first");
    const holderName = `${run}-held-${sequence++}`; const opName = `${run}-close-${sequence++}`; const revokeName = `${run}-revoke-${sequence++}`;
    const holderDb = namedDatabase(holderName); const opDb = namedDatabase(opName); const revokeDb = namedDatabase(revokeName);
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: () => void; const ready = new Promise<void>((resolve) => { acquired = resolve; });
    const holding = holderDb.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${to}, 0)) IS NULL`);
      acquired(); await held;
    }, { timeout: 10_000 });
    let closing: Promise<unknown> | undefined; let revoking: Promise<unknown> | undefined; let finished = false;
    try {
      expect(await Promise.race([ready.then(() => true), holding.then(() => false, () => false)])).toBe(true);
      const holderPid = await lockHolder(to, holderName, "ExclusiveLock");
      closing = closeWhatsAppHandoff(opDb, principal, conversation.id).then((value) => value, (error: unknown) => error);
      const closePid = await waitForSpecificAdvisoryWait(to, opName, holderPid);
      revoking = revokeDb.staffSession.update({ where: { id: principal.staffSessionId }, data: { revokedAt: new Date() } })
        .then(() => null, (error: unknown) => error).finally(() => { finished = true; });
      await waitForSpecificTransactionBlock(revokeName, closePid, () => finished);
      release(); await holding;
      expect(await closing).toMatchObject({ state: "CLOSED" });
      expect(await revoking).toBeNull();
      expect(await db.auditEvent.count({ where: { action: "WHATSAPP_HANDOFF_CLOSED", entityId: conversation.id } })).toBe(1);
      await expect(listWhatsAppHandoffs(db, principal)).rejects.toThrow("WhatsApp handoff unavailable");
    } finally {
      release(); await Promise.allSettled([holding, ...(closing ? [closing] : []), ...(revoking ? [revoking] : [])]);
      await Promise.all([holderDb.$disconnect(), opDb.$disconnect(), revokeDb.$disconnect()]);
    }
  }, 15_000);

  it.each([["handoff", "session"], ["handoff", "MFA"], ["review", "session"], ["review", "MFA"]] as const)(
    "refuses %s when %s expires while waiting for the exact sender lock", async (operation, expiring) => {
      const to = address(); const buyer = operation === "review" ? await buyerWith(to, "GRANTED") : null;
      const conversation = operation === "handoff" ? await syntheticHandoff(to) : null;
      const hash = operation === "review" ? await syntheticReviewReceipt() : "";
      const expiresAt = expiring === "session" ? new Date(Date.now() + 60_000) : new Date(mfaAt.getTime() + 10 * 60_000);
      const principal = await additionalSession(`expire-${operation}-${expiring}`, expiresAt);
      let current = new Date(); const clock = () => current;
      const holderName = `${run}-held-${sequence++}`; const opName = `${run}-op-${sequence++}`;
      const holderDb = namedDatabase(holderName); const opDb = namedDatabase(opName);
      let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
      let acquired!: () => void; const ready = new Promise<void>((resolve) => { acquired = resolve; });
      const holding = holderDb.$transaction(async (tx) => {
        await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${to}, 0)) IS NULL`);
        acquired(); await held;
      }, { timeout: 10_000 });
      let acting: Promise<unknown> | undefined;
      try {
        expect(await Promise.race([ready.then(() => true), holding.then(() => false, () => false)])).toBe(true);
        const holderPid = await lockHolder(to, holderName, "ExclusiveLock");
        const action = operation === "handoff" ? closeWhatsAppHandoff(opDb, principal, conversation!.id, clock)
          : acknowledgeUnhandledWhatsAppReceipt(opDb, principal, hash, true, [to], false, clock);
        acting = action.then((value) => value, (error: unknown) => error);
        await waitForSpecificAdvisoryWait(to, opName, holderPid);
        // Advance only the injected service clock; PostgreSQL lock contention is real.
        current = expiring === "session" ? expiresAt : new Date(mfaAt.getTime() + 5 * 60_000 + 1);
        release(); await holding;
        expect(await acting).toMatchObject({ message: operation === "handoff" ? "WhatsApp handoff unavailable" : "WhatsApp review unavailable" });
        if (conversation) {
          expect((await db.whatsAppConversation.findUniqueOrThrow({ where: { id: conversation.id } })).state).toBe("HUMAN_HANDOFF");
          expect(await db.auditEvent.count({ where: { action: "WHATSAPP_HANDOFF_CLOSED", entityId: conversation.id } })).toBe(0);
        } else {
          expect(await db.auditEvent.count({ where: { action: "WHATSAPP_UNHANDLED_REVIEWED", entityId: hash } })).toBe(0);
          expect(await db.messagingConsent.findUniqueOrThrow({ where: { buyerId_channel_address: { buyerId: buyer!.id, channel: "WHATSAPP", address: to } } }))
            .toMatchObject({ status: "GRANTED" });
          expect(await db.idempotencyRecord.count({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(to) } })).toBe(0);
        }
      } finally {
        release(); await Promise.allSettled([holding, ...(acting ? [acting] : [])]);
        if (hash) await db.auditEvent.deleteMany({ where: { action: "WHATSAPP_UNHANDLED_WEBHOOK", entityId: hash } });
        await Promise.all([holderDb.$disconnect(), opDb.$disconnect()]);
      }
    }, 15_000);

  it.each(["handoff", "review"] as const)("rolls back %s writes and audit if authorization expires just before return", async (operation) => {
    const to = address(); const principal = await additionalSession(`late-expiry-${operation}`);
    const buyer = operation === "review" ? await buyerWith(to, "GRANTED") : null;
    const conversation = operation === "handoff" ? await syntheticHandoff(to) : null;
    const hash = operation === "review" ? await syntheticReviewReceipt() : "";
    const initial = new Date(); let checks = 0;
    const clock = () => ++checks < (operation === "handoff" ? 3 : 5) ? initial : new Date(initial.getTime() + 60_000);
    try {
      const action = operation === "handoff" ? closeWhatsAppHandoff(db, principal, conversation!.id, clock)
        : acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true, [to], false, clock);
      await expect(action).rejects.toThrow(operation === "handoff" ? "WhatsApp handoff unavailable" : "WhatsApp review unavailable");
      if (conversation) {
        expect((await db.whatsAppConversation.findUniqueOrThrow({ where: { id: conversation.id } })).state).toBe("HUMAN_HANDOFF");
        expect(await db.auditEvent.count({ where: { action: "WHATSAPP_HANDOFF_CLOSED", entityId: conversation.id } })).toBe(0);
      } else {
        expect(await db.auditEvent.count({ where: { action: "WHATSAPP_UNHANDLED_REVIEWED", entityId: hash } })).toBe(0);
        expect(await db.messagingConsent.findUniqueOrThrow({ where: { buyerId_channel_address: { buyerId: buyer!.id, channel: "WHATSAPP", address: to } } }))
          .toMatchObject({ status: "GRANTED" });
        expect(await db.idempotencyRecord.count({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(to) } })).toBe(0);
      }
    } finally {
      if (hash) await db.auditEvent.deleteMany({ where: { action: "WHATSAPP_UNHANDLED_WEBHOOK", entityId: hash } });
    }
  });

  it.each(["handoff index", "handoff detail", "review index", "review detail"] as const)(
    "does not return %s or commit its view audit if authorization expires during audit", async (view) => {
      const principal = await additionalSession(`view-${view}`); const to = address();
      const conversation = view.startsWith("handoff") ? await syntheticHandoff(to) : null;
      const hash = view.startsWith("review") ? await syntheticReviewReceipt() : "";
      const actionName = view === "handoff index" ? "WHATSAPP_HANDOFF_INDEX_VIEWED" : view === "handoff detail" ? "WHATSAPP_HANDOFF_DETAIL_VIEWED"
        : view === "review index" ? "WHATSAPP_UNHANDLED_INDEX_VIEWED" : "WHATSAPP_UNHANDLED_RECEIPT_VIEWED";
      const auditCount = await db.auditEvent.count({ where: { actorId: ownerId, action: actionName } });
      const initial = new Date(); let checks = 0;
      const clock = () => ++checks < 3 ? initial : new Date(initial.getTime() + 60_000);
      try {
        const action = view === "handoff index" ? listWhatsAppHandoffs(db, principal, clock)
          : view === "handoff detail" ? getWhatsAppHandoff(db, principal, conversation!.id, clock)
            : view === "review index" ? listUnhandledWhatsAppReceipts(db, principal, clock)
              : getUnhandledWhatsAppReceipt(db, principal, hash, clock);
        await expect(action).rejects.toThrow(view.startsWith("handoff") ? "WhatsApp handoff unavailable" : "WhatsApp review unavailable");
        expect(await db.auditEvent.count({ where: { actorId: ownerId, action: actionName } })).toBe(auditCount);
      } finally {
        if (hash) await db.auditEvent.deleteMany({ where: { action: "WHATSAPP_UNHANDLED_WEBHOOK", entityId: hash } });
      }
    });

  it("serializes an inbound STOP with the specific in-flight sender and blocks later intents", async () => {
    const to = address(); const buyer = await buyerWith(to, "GRANTED");
    const senderName = `jata_send_${run}`; const stopName = `jata_stop_${run}`;
    const senderDb = namedDatabase(senderName); const stopDb = namedDatabase(stopName);
    let release!: () => void; let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const fetchImpl = vi.fn(async () => { started(); await wait; return new Response(JSON.stringify({ messages: [{ id: "wamid.syntheticSTOP" }] }), { status: 200 }); });
    const sending = sendConsentedWhatsAppTemplate(senderDb, input(buyer.id, to), { env: ENV, fetchImpl });
    let stopping: Promise<"accepted" | "duplicate"> | undefined;
    try {
      const began = await Promise.race([entered.then(() => true), sending.then(() => false)]);
      expect(began).toBe(true);
      const senderPid = await lockHolder(to, senderName, "ExclusiveLock");
      const id = `wamid.synthetic-stop-${run}`; inboundIds.push(id);
      const rawBody = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID, changes: [{ field: "messages", value: {
        metadata: { phone_number_id: ENV.WHATSAPP_PHONE_NUMBER_ID, display_phone_number: "12025550100" },
        messages: [{ id, from: to.slice(1), timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "STOP" } }],
      } }] }] }));
      const secret = "synthetic-webhook-secret-at-least-32-bytes";
      const signatureHeader = "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
      receiptHashes.push(createHash("sha256").update(rawBody).digest("hex"));
      stopping = ingestVerifiedWhatsAppWebhook(stopDb, { rawBody, signatureHeader, appSecret: secret,
        businessPhoneE164: "+12025550100", phoneNumberId: ENV.WHATSAPP_PHONE_NUMBER_ID, wabaId: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID });
      try { await waitForSpecificAdvisoryWait(to, stopName, senderPid); } finally { release(); }
      expect(await sending).toMatchObject({ state: "SENT" });
      expect(await stopping).toBe("accepted");
      const later = okFetch();
      expect(await sendConsentedWhatsAppTemplate(db, input(buyer.id, to), { env: ENV, fetchImpl: later }))
        .toMatchObject({ state: "REFUSED", reason: "CONSENT_NOT_GRANTED" });
      expect(later).not.toHaveBeenCalled();
    } finally {
      release();
      await Promise.allSettled([sending, ...(stopping ? [stopping] : [])]);
      await Promise.all([senderDb.$disconnect(), stopDb.$disconnect()]);
    }
  }, 15_000);
});
