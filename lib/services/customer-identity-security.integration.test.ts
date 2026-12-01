import { createHash, createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { requestCustomerEmailChallenge, verifyCustomerEmailChallenge } from "./customer-email-auth";
import { createCommerceSessionToken, hashCommerceSessionToken } from "./commerce-session-crypto";
import { dispatchOutboxEvent } from "./dispatch-outbox-event";
import { createCustomerWhatsAppLink, lockCustomerWhatsAppLinks, unlinkCustomerWhatsApp } from "./customer-whatsapp-linking";
import { ingestVerifiedWhatsAppWebhook } from "./whatsapp-webhook-ingest";

/**
 * Synthetic, local-only identity regressions. A successful run does not prove
 * provider ownership, delivery, production authorization or migration safety.
 * No email or WhatsApp provider is contacted by these tests.
 */
const ciUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const labUrl = process.env.JATA_IDENTITY_LAB_DATABASE_URL ?? "";
const labMatch = /^postgresql:\/\/ci:ci@127\.0\.0\.1:5432\/(jata_identity_review_[0-9a-f]{16})\?schema=public$/.exec(labUrl);
const useLab = process.env.JATA_IDENTITY_LAB === "1" && process.env.GITHUB_ACTIONS !== "true" && !!labMatch;
const useCi = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === ciUrl;
const enabled = useLab || useCi;
const expectedName = useLab ? labMatch![1] : "jata_foods_ci";
const db = createDbClient(useLab ? labUrl : useCi ? ciUrl : "postgresql://missing:missing@database-not-configured.invalid:5432/missing");
const run = randomBytes(8).toString("hex");
const emailPepper = "synthetic-identity-email-hmac-secret-00000000000000";
const ipPepper = "synthetic-identity-ip-hmac-secret-1111111111111111";
const ratePepper = "synthetic-identity-rate-hmac-secret-22222222222222";
const emailHash = (value: string) => createHmac("sha256", emailPepper).update(`customer-email:${value.trim().toLowerCase()}`).digest("hex");
const codeHash = (email: string, code: string) => createHmac("sha256", emailPepper).update(`customer-login:${emailHash(email)}:${code}`).digest("hex");
const address = (label: string) => `identity-${label}-${run}@example.invalid`;
const providerSecret = "synthetic-whatsapp-webhook-secret-000000000000000";
const principalIds = new Set<string>();
const emailHashes = new Set<string>();
const challengeIds = new Set<string>();
const rateKeys = new Set<string>();
const messageIds = new Set<string>();
const receiptHashes = new Set<string>();
const phoneNumbers = new Set<string>();
let verifiedDisposable = false;
let sequence = 0;
const fixtureIps = new Map<string, string>();

async function verifyDisposable() {
  const [identity] = await db.$queryRaw<Array<{ name: string; role: string; port: number; dir: string }>>`
    SELECT current_database() AS name, current_user AS role, inet_server_port() AS port,
      current_setting('data_directory') AS dir`;
  const expectedDir = process.env.GITHUB_ACTIONS === "true" ? "/var/lib/postgresql/data" : `${process.cwd()}/node_modules/.lab/main`;
  if (!identity || identity.name !== expectedName || identity.role !== "ci" || identity.port !== 5432 || identity.dir !== expectedDir) {
    throw new Error("Not the exact disposable customer identity test database");
  }
}

function fixtureIp(email: string) {
  const existing = fixtureIps.get(email);
  if (existing) return existing;
  const ip = `2001:db8:${run.slice(0, 4)}:${run.slice(4, 8)}:${(fixtureIps.size + 1).toString(16)}::1`;
  fixtureIps.set(email, ip);
  return ip;
}

function registerRateKeys(hash: string, inputIp: string) {
  let ip = isIP(inputIp) === 4 ? inputIp : new URL(`http://[${inputIp}]/`).hostname.slice(1, -1).toLowerCase();
  const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(ip);
  if (mapped) {
    const high = Number.parseInt(mapped[1], 16); const low = Number.parseInt(mapped[2], 16);
    ip = `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  const ipHash = createHmac("sha256", ipPepper).update(`customer-ip:${ip}`).digest("hex");
  for (const action of ["request", "verify"]) {
    for (const [kind, value] of [["email", hash], ["ip", ipHash]]) {
      rateKeys.add(createHmac("sha256", ratePepper).update(`customer-${action}-${kind}-rate:${value}`).digest("hex"));
    }
  }
}

function registerEmail(email: string) {
  const hash = emailHash(email); emailHashes.add(hash);
  registerRateKeys(hash, fixtureIp(email));
  return hash;
}

async function seedEligible(email: string) {
  const hash = registerEmail(email);
  const principal = await db.commercePrincipal.create({ data: {
    kind: "CUSTOMER", status: "ACTIVE",
    identities: { create: { issuer: "urn:jata-foods:email", subject: hash,
      verifiedAt: new Date(Date.now() - 60_000), assurance: "PASSWORDLESS_VERIFIED" } },
  } });
  principalIds.add(principal.id);
  return principal;
}

async function seedEmailChallenge(email: string, code: string, createdAt: Date, expiresAt = new Date(Date.now() + 600_000)) {
  const hash = registerEmail(email);
  const challenge = await db.commerceEmailLoginChallenge.create({ data: { emailHash: hash, codeHash: codeHash(email, code), createdAt, expiresAt } });
  challengeIds.add(challenge.id);
  return challenge;
}

function phone() {
  sequence += 1;
  const suffix = String(BigInt(`0x${run}`) % 1_000_000_000n).padStart(9, "0");
  const result = `+1555${String(sequence).padStart(2, "0")}${suffix}`;
  phoneNumbers.add(result);
  return result;
}

function envelope(id: string, from: string, text: string) {
  messageIds.add(id);
  const rawBody = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1577507910876637", changes: [{
    field: "messages", value: { metadata: { phone_number_id: "1410689095470986", display_phone_number: "254724317010" },
      messages: [{ id, from: from.slice(1), timestamp: "1795881700", type: "text", text: { body: text } }] },
  }] }] }));
  const hash = createHash("sha256").update(rawBody).digest("hex"); receiptHashes.add(hash);
  return { rawBody, signatureHeader: `sha256=${createHmac("sha256", providerSecret).update(rawBody).digest("hex")}`,
    appSecret: providerSecret, businessPhoneE164: "+254724317010", phoneNumberId: "1410689095470986", wabaId: "1577507910876637" };
}

async function seedLink(principalId: string, phoneE164: string, expiresAt = new Date(Date.now() + 600_000)) {
  const token = randomBytes(24).toString("base64url");
  const sessionToken = createCommerceSessionToken();
  const session = await db.commerceSession.create({ data: { principalId, tokenHash: hashCommerceSessionToken(sessionToken),
    assurance: "PASSWORDLESS_VERIFIED", authenticatedAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() + 600_000) } });
  await db.commerceWhatsAppLinkChallenge.create({ data: { principalId, sessionId: session.id, phoneE164,
    tokenHash: createHash("sha256").update(token).digest("hex"), expiresAt } });
  return token;
}

async function rejected(promise: Promise<unknown>) {
  return promise.then(() => false, () => true);
}

function namedClient(name: string) {
  const url = new URL(useLab ? labUrl : ciUrl);
  url.searchParams.set("application_name", name);
  return createDbClient(url.toString());
}

async function waitForBlockedClient(name: string, holderPid: number, finished: () => boolean) {
  for (let i = 0; i < 100; i += 1) {
    const rows = await db.$queryRaw<Array<{ pid: number }>>`
      SELECT actor.pid FROM pg_stat_activity actor WHERE actor.datname = current_database()
        AND actor.application_name = ${name} AND actor.state = 'active' AND actor.wait_event_type = 'Lock'
        AND ${holderPid}::integer = ANY(pg_blocking_pids(actor.pid))`;
    if (rows.length === 1 && rows[0].pid !== holderPid) return;
    if (finished()) throw new Error("Operation finished before the expected lock wait");
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error("The expected disposable PostgreSQL lock wait was not observed");
}

describe.skipIf(!enabled)("customer identity security on disposable PostgreSQL", () => {
  beforeAll(async () => {
    await verifyDisposable(); verifiedDisposable = true;
    vi.stubEnv("CUSTOMER_EMAIL_AUTH_ENABLED", "true");
    vi.stubEnv("CUSTOMER_WHATSAPP_LINKING_ENABLED", "true");
    vi.stubEnv("EMAIL_CHALLENGE_HMAC_PEPPER", emailPepper);
    vi.stubEnv("CUSTOMER_AUTH_IP_HMAC_PEPPER", ipPepper);
    vi.stubEnv("CUSTOMER_AUTH_RATE_LIMIT_HMAC_PEPPER", ratePepper);
    vi.stubEnv("RESEND_API_KEY", "synthetic-not-a-real-credential");
    vi.stubEnv("CUSTOMER_AUTH_EMAIL_FROM", "Synthetic <sender@example.invalid>");
    vi.stubEnv("PUBLIC_BASE_URL", "https://fixture.example.invalid");
    vi.stubEnv("TRUSTED_PROXY_IP_HMAC_SECRET", "synthetic-signed-proxy-secret-3333333333333333");
    // Explicitly prevent network I/O, even if a request test exercises delivery.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  });

  afterAll(async () => {
    try {
      if (!verifiedDisposable) return;
      await verifyDisposable();
      const hashes = [...receiptHashes];
      await db.auditEvent.deleteMany({ where: { entityId: { in: hashes }, action: { in: [
        "CUSTOMER_WHATSAPP_IDENTITY_LINKED", "WHATSAPP_UNHANDLED_WEBHOOK", "WHATSAPP_FOREIGN_WEBHOOK_EXCLUDED", "WHATSAPP_INBOUND_OPT_OUT",
      ] } } });
      await db.whatsAppConversation.deleteMany({ where: { senderE164: { in: [...phoneNumbers] } } });
      await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: { in: [...messageIds] } } });
      await db.outboxEvent.deleteMany({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: { in: hashes } } });
      await db.whatsAppWebhookReceipt.deleteMany({ where: { payloadHash: { in: hashes } } });
      // A deliberately failing test can expose an unexpected automatically
      // created principal. Its identity is still scoped to this run's hashes.
      const mappings = await db.commerceExternalIdentity.findMany({ where: { issuer: "urn:jata-foods:email", subject: { in: [...emailHashes] } },
        select: { principalId: true } });
      for (const mapping of mappings) principalIds.add(mapping.principalId);
      const challenges = await db.commerceEmailLoginChallenge.findMany({ where: { emailHash: { in: [...emailHashes] } }, select: { id: true } });
      for (const challenge of challenges) challengeIds.add(challenge.id);
      const linkChallenges = await db.commerceWhatsAppLinkChallenge.findMany({ where: { principalId: { in: [...principalIds] } }, select: { id: true } });
      await db.auditEvent.deleteMany({ where: { OR: [
        { action: "CUSTOMER_EMAIL_AUTHENTICATED", entityId: { in: [...principalIds] } },
        { action: { in: ["CUSTOMER_EMAIL_CHALLENGE_REQUESTED", "CUSTOMER_EMAIL_CHALLENGE_REJECTED"] }, entityId: { in: [...challengeIds] } },
        { action: "CUSTOMER_WHATSAPP_LINK_REQUESTED", entityId: { in: linkChallenges.map((challenge) => challenge.id) } },
        { action: "CUSTOMER_WHATSAPP_IDENTITY_UNLINKED", entityId: { in: [...principalIds] } },
      ] } });
      await db.commercePrincipal.deleteMany({ where: { id: { in: [...principalIds] } } });
      await db.commerceEmailLoginChallenge.deleteMany({ where: { emailHash: { in: [...emailHashes] } } });
      await db.publicIntakeRateLimitBucket.deleteMany({ where: { keyHash: { in: [...rateKeys] } } });
    } finally {
      vi.doUnmock("@/lib/db"); vi.unstubAllGlobals(); vi.unstubAllEnvs();
      await db.$disconnect();
    }
  });

  it("persists wrong-code attempts and refuses a correct code after five failures", async () => {
    const email = address("attempts");
    await seedEligible(email);
    const challenge = await seedEmailChallenge(email, "111111", new Date(Date.now() - 1000));
    for (let i = 0; i < 5; i += 1) expect(await rejected(verifyCustomerEmailChallenge(db, { email, code: "000000", clientIp: fixtureIp(email) }))).toBe(true);
    expect((await db.commerceEmailLoginChallenge.findUniqueOrThrow({ where: { id: challenge.id } })).attempts).toBe(5);
    expect(await rejected(verifyCustomerEmailChallenge(db, { email, code: "111111", clientIp: fixtureIp(email) }))).toBe(true);
  });

  it("enforces the mailbox verification limit even after a fresh challenge and different IP", async () => {
    const email = address("email-rate"); const principal = await seedEligible(email);
    await seedEmailChallenge(email, "111111", new Date(Date.now() - 2000));
    for (let i = 0; i < 5; i += 1) expect(await rejected(verifyCustomerEmailChallenge(db, { email, code: "000000", clientIp: fixtureIp(email) }))).toBe(true);
    await seedEmailChallenge(email, "222222", new Date());
    const alternateIp = fixtureIp(`${email}-alternate`); registerRateKeys(emailHash(email), alternateIp);
    expect(await rejected(verifyCustomerEmailChallenge(db, { email, code: "222222", clientIp: alternateIp }))).toBe(true);
    expect(await db.commerceSession.count({ where: { principalId: principal.id } })).toBe(0);
  });

  it("never resurrects an older still-unconsumed code after the newest succeeds", async () => {
    const email = address("old-replay");
    const principal = await seedEligible(email);
    await seedEmailChallenge(email, "111111", new Date(Date.now() - 3000));
    await seedEmailChallenge(email, "222222", new Date(Date.now() - 1000));
    const result = await verifyCustomerEmailChallenge(db, { email, code: "222222", clientIp: fixtureIp(email) });
    expect(result.principalId).toBe(principal.id);
    expect(await rejected(verifyCustomerEmailChallenge(db, { email, code: "111111", clientIp: fixtureIp(email) }))).toBe(true);
    expect(await db.commerceSession.count({ where: { principalId: principal.id } })).toBe(1);
  });

  it("never leaves multiple usable email codes after a resend", async () => {
    const email = address("resend");
    await seedEligible(email);
    const sendsBefore = vi.mocked(fetch).mock.calls.length;
    await requestCustomerEmailChallenge(db, { email, clientIp: fixtureIp(email) });
    await requestCustomerEmailChallenge(db, { email, clientIp: fixtureIp(email) }).catch(() => undefined);
    expect(vi.mocked(fetch).mock.calls.length - sendsBefore).toBe(1);
    expect(await db.commerceEmailLoginChallenge.count({ where: { emailHash: emailHash(email),
      consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: 5 } } })).toBe(1);
  });

  it("shares an IP rate limit across equivalent IPv6 spellings", async () => {
    const shortIp = `2001:db8:${run.slice(0, 4)}:${run.slice(4, 8)}:f00d::1`;
    const longIp = `2001:0db8:${run.slice(0, 4)}:${run.slice(4, 8)}:f00d:0000:0000:0001`;
    const sendsBefore = vi.mocked(fetch).mock.calls.length;
    for (let i = 0; i < 6; i += 1) {
      const email = address(`ip-limit-${i}`); registerEmail(email);
      const ip = i % 2 ? longIp : shortIp; registerRateKeys(emailHash(email), ip);
      const refused = await rejected(requestCustomerEmailChallenge(db, { email, clientIp: ip }));
      expect(refused).toBe(i === 5);
    }
    expect(vi.mocked(fetch).mock.calls.length - sendsBefore).toBe(5);
  });

  it("shares an IP rate limit between IPv4 and IPv4-mapped IPv6", async () => {
    const ipv4 = `192.0.2.${(Number.parseInt(run.slice(0, 2), 16) % 200) + 1}`;
    const sendsBefore = vi.mocked(fetch).mock.calls.length;
    for (let i = 0; i < 6; i += 1) {
      const email = address(`mapped-ip-limit-${i}`); registerEmail(email);
      const ip = i % 2 ? `::ffff:${ipv4}` : ipv4; registerRateKeys(emailHash(email), ip);
      expect(await rejected(requestCustomerEmailChallenge(db, { email, clientIp: ip }))).toBe(i === 5);
    }
    expect(vi.mocked(fetch).mock.calls.length - sendsBefore).toBe(5);
  });

  it("serializes concurrent requests to one usable email challenge", async () => {
    const email = address("concurrent-requests"); await seedEligible(email);
    const sendsBefore = vi.mocked(fetch).mock.calls.length;
    const attempts = await Promise.allSettled([
      requestCustomerEmailChallenge(db, { email, clientIp: fixtureIp(email) }),
      requestCustomerEmailChallenge(db, { email, clientIp: fixtureIp(email) }),
    ]);
    expect(attempts.some((result) => result.status === "fulfilled")).toBe(true);
    expect(vi.mocked(fetch).mock.calls.length - sendsBefore).toBe(1);
    expect(await db.commerceEmailLoginChallenge.count({ where: { emailHash: emailHash(email), consumedAt: null } })).toBe(1);
  });

  it("invalidates old codes after the cooldown and fails closed on tied legacy timestamps", async () => {
    const email = address("resend-expired-cooldown"); const principal = await seedEligible(email);
    const start = new Date();
    const getLastCode = () => {
      const call = vi.mocked(fetch).mock.calls.at(-1);
      const body = JSON.parse(String(call?.[1]?.body)) as { text: string };
      const code = /verification code is (\d{6})/.exec(body.text)?.[1];
      if (!code) throw new Error("Synthetic delivery did not contain a code");
      return code;
    };
    await requestCustomerEmailChallenge(db, { email, clientIp: fixtureIp(email), now: start });
    const oldCode = getLastCode();
    const later = new Date(start.getTime() + 61_000);
    await requestCustomerEmailChallenge(db, { email, clientIp: fixtureIp(email), now: later });
    const newCode = getLastCode();
    expect(await db.commerceEmailLoginChallenge.count({ where: { emailHash: emailHash(email), consumedAt: null } })).toBe(1);
    if (oldCode !== newCode) expect(await rejected(verifyCustomerEmailChallenge(db, { email, code: oldCode, clientIp: fixtureIp(email), now: later }))).toBe(true);
    expect((await verifyCustomerEmailChallenge(db, { email, code: newCode, clientIp: fixtureIp(email), now: later })).principalId).toBe(principal.id);

    const tied = address("tied"); await seedEligible(tied);
    const sameTime = new Date(Date.now() - 5000);
    await seedEmailChallenge(tied, "111111", sameTime);
    await seedEmailChallenge(tied, "222222", sameTime);
    expect(await rejected(verifyCustomerEmailChallenge(db, { email: tied, code: "111111", clientIp: fixtureIp(tied) }))).toBe(true);
    expect(await rejected(verifyCustomerEmailChallenge(db, { email: tied, code: "222222", clientIp: fixtureIp(tied) }))).toBe(true);
  });

  it("consumes a challenge when synthetic email delivery fails", async () => {
    const email = address("delivery-failure"); await seedEligible(email);
    vi.mocked(fetch).mockRejectedValueOnce(new Error("synthetic provider failure"));
    expect(await rejected(requestCustomerEmailChallenge(db, { email, clientIp: fixtureIp(email) }))).toBe(true);
    const rows = await db.commerceEmailLoginChallenge.findMany({ where: { emailHash: emailHash(email) } });
    expect(rows).toHaveLength(1);
    expect(rows[0].consumedAt).toBeInstanceOf(Date);
  });

  it("does not create a principal for a mailbox without an eligible mapping", async () => {
    const email = address("unknown");
    await seedEmailChallenge(email, "333333", new Date(Date.now() - 1000));
    expect(await rejected(verifyCustomerEmailChallenge(db, { email, code: "333333", clientIp: fixtureIp(email) }))).toBe(true);
    expect(await db.commerceExternalIdentity.findUnique({ where: { issuer_subject: {
      issuer: "urn:jata-foods:email", subject: emailHash(email),
    } } })).toBeNull();
  });

  it("does not redeem a code requested before the identity mapping was verified", async () => {
    const email = address("pre-provisioned-code"); const principal = await seedEligible(email);
    await seedEmailChallenge(email, "343434", new Date(Date.now() - 30_000));
    await db.commerceExternalIdentity.update({ where: { issuer_subject: { issuer: "urn:jata-foods:email", subject: emailHash(email) } },
      data: { verifiedAt: new Date(Date.now() - 5000) } });
    expect(await rejected(verifyCustomerEmailChallenge(db, { email, code: "343434", clientIp: fixtureIp(email) }))).toBe(true);
    expect(await db.commerceSession.count({ where: { principalId: principal.id } })).toBe(0);
  });

  it("allows at most one concurrent use of a valid code and creates no buyer membership", async () => {
    const email = address("concurrent"); const principal = await seedEligible(email);
    await seedEmailChallenge(email, "444444", new Date(Date.now() - 1000));
    const outcomes = await Promise.allSettled([
      verifyCustomerEmailChallenge(db, { email, code: "444444", clientIp: fixtureIp(email) }),
      verifyCustomerEmailChallenge(db, { email, code: "444444", clientIp: fixtureIp(email) }),
    ]);
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await db.commerceSession.count({ where: { principalId: principal.id } })).toBe(1);
    expect(await db.buyerMembership.count({ where: { principalId: principal.id } })).toBe(0);
  });

  it("refuses an already-expired email challenge", async () => {
    const email = address("expired"); await seedEligible(email);
    await seedEmailChallenge(email, "555555", new Date(Date.now() - 5000), new Date(Date.now() - 1000));
    expect(await rejected(verifyCustomerEmailChallenge(db, { email, code: "555555", clientIp: fixtureIp(email) }))).toBe(true);
  });

  it("waits for identity removal before deciding whether a code may create a session", async () => {
    const email = address("identity-revocation-race"); const principal = await seedEligible(email);
    await seedEmailChallenge(email, "666666", new Date(Date.now() - 1000));
    const identity = await db.commerceExternalIdentity.findUniqueOrThrow({ where: { issuer_subject: {
      issuer: "urn:jata-foods:email", subject: emailHash(email),
    } } });
    const holderDb = namedClient(`identity_${run}_mapping_holder`); const waiterName = `identity_${run}_mapping_waiter`;
    const waiterDb = namedClient(waiterName);
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let announce!: (pid: number) => void; const ready = new Promise<number>((resolve) => { announce = resolve; });
    const removing = holderDb.$transaction(async (tx) => {
      await tx.commerceExternalIdentity.delete({ where: { id: identity.id } });
      const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      announce(row.pid); await held;
    }, { timeout: 15_000 });
    let verifying: Promise<boolean> | undefined; let finished = false;
    try {
      const pid = await Promise.race([ready, removing.then(() => { throw new Error("Identity removal ended before locking"); })]);
      verifying = rejected(verifyCustomerEmailChallenge(waiterDb, { email, code: "666666", clientIp: fixtureIp(email) }))
        .finally(() => { finished = true; });
      await waitForBlockedClient(waiterName, pid, () => finished);
      release(); await removing;
      expect(await verifying).toBe(true);
      expect(await db.commerceSession.count({ where: { principalId: principal.id } })).toBe(0);
    } finally {
      release(); await Promise.allSettled([removing, ...(verifying ? [verifying] : [])]);
      await Promise.all([holderDb.$disconnect(), waiterDb.$disconnect()]);
    }
  }, 20_000);

  it("refuses a code that expires while its row lock is held", async () => {
    const email = address("expiry-lock"); const principal = await seedEligible(email);
    const challenge = await seedEmailChallenge(email, "666666", new Date(Date.now() - 1000));
    const holderDb = namedClient(`identity_${run}_expiry_holder`); const waiterName = `identity_${run}_expiry_waiter`;
    const waiterDb = namedClient(waiterName);
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let announce!: (value: { pid: number; expiresAt: Date }) => void;
    const ready = new Promise<{ pid: number; expiresAt: Date }>((resolve) => { announce = resolve; });
    const holding = holderDb.$transaction(async (tx) => {
      const expiresAt = new Date(Date.now() + 5000);
      await tx.commerceEmailLoginChallenge.update({ where: { id: challenge.id }, data: { expiresAt } });
      const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      announce({ pid: row.pid, expiresAt }); await held;
    }, { timeout: 15_000 });
    let verifying: Promise<boolean> | undefined; let finished = false;
    try {
      const { pid, expiresAt } = await Promise.race([ready, holding.then(() => { throw new Error("Expiry fixture ended before locking"); })]);
      expect(Date.now()).toBeLessThan(expiresAt.getTime());
      verifying = rejected(verifyCustomerEmailChallenge(waiterDb, { email, code: "666666", clientIp: fixtureIp(email) }))
        .finally(() => { finished = true; });
      await waitForBlockedClient(waiterName, pid, () => finished);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiresAt.getTime() - Date.now() + 100)));
      release(); await holding;
      expect(await verifying).toBe(true);
      expect(await db.commerceSession.count({ where: { principalId: principal.id } })).toBe(0);
    } finally {
      release(); await Promise.allSettled([holding, ...(verifying ? [verifying] : [])]);
      await Promise.all([holderDb.$disconnect(), waiterDb.$disconnect()]);
    }
  }, 20_000);

  it("never stores the live LINK token in the scoped receipt or inbound row", async () => {
    const principal = await seedEligible(address("token-storage"));
    const target = phone(); const token = await seedLink(principal.id, target);
    const id = `wamid.identity-${run}-token`; const payload = envelope(id, target, `LINK ${token}`);
    expect(await ingestVerifiedWhatsAppWebhook(db, payload)).toBe("accepted");
    const hash = createHash("sha256").update(payload.rawBody).digest("hex");
    const receipt = await db.whatsAppWebhookReceipt.findUniqueOrThrow({ where: { payloadHash: hash } });
    const inbound = await db.whatsAppInboundMessage.findUniqueOrThrow({ where: { providerMessageId: id } });
    // Boolean assertions avoid exposing even synthetic bearer tokens in CI failure logs.
    expect(JSON.stringify(receipt.payload).includes(token)).toBe(false);
    expect(JSON.stringify(inbound).includes(token)).toBe(false);
    expect(await db.commerceWhatsAppIdentity.findUnique({ where: { phoneE164: target } })).toMatchObject({ principalId: principal.id, revokedAt: null });
    expect(await db.buyerMembership.count({ where: { principalId: principal.id } })).toBe(0);
    const outbox = await db.outboxEvent.findFirstOrThrow({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: hash } });
    expect(await dispatchOutboxEvent(db, { id: outbox.id, aggregateType: "WHATSAPP_WEBHOOK", eventType: "whatsapp.webhook.received",
      aggregateId: hash, payload: outbox.payload, attempts: 1, leaseToken: "synthetic-lease" })).toBe("acknowledged");
    const audits = await db.auditEvent.findMany({ where: { entityId: hash } });
    expect(JSON.stringify(audits).includes(token)).toBe(false);
    expect(JSON.stringify(outbox.payload).includes(token)).toBe(false);
    expect(await ingestVerifiedWhatsAppWebhook(db, payload)).toBe("duplicate");
    await db.commerceWhatsAppIdentity.update({ where: { phoneE164: target }, data: { revokedAt: new Date() } });
    await ingestVerifiedWhatsAppWebhook(db, envelope(`wamid.identity-${run}-replayed-link`, target, `LINK ${token}`));
    expect((await db.commerceWhatsAppIdentity.findUniqueOrThrow({ where: { phoneE164: target } })).revokedAt).toBeInstanceOf(Date);
  });

  it("marks a processing failure only when the durable message content also matches", async () => {
    const target = phone(); const id = `wamid.identity-${run}-failure-content`;
    await db.whatsAppInboundMessage.create({ data: { providerMessageId: id, fromE164: target, kind: "text",
      text: "existing synthetic content", providerTimestamp: new Date(1795881700 * 1000) } });
    const conflicting = envelope(id, target, "different synthetic content");
    const matching = envelope(id, target, "existing synthetic content");
    await ingestVerifiedWhatsAppWebhook(db, conflicting);
    await ingestVerifiedWhatsAppWebhook(db, matching);
    const failingDb = { whatsAppWebhookReceipt: db.whatsAppWebhookReceipt,
      whatsAppInboundMessage: { findUnique: vi.fn().mockRejectedValue(new Error("synthetic transient read error")) },
      $executeRaw: db.$executeRaw.bind(db) } as unknown as PrismaClient;
    const dispatch = async (rawBody: Uint8Array) => {
      const hash = createHash("sha256").update(rawBody).digest("hex");
      const row = await db.outboxEvent.findFirstOrThrow({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: hash } });
      return dispatchOutboxEvent(failingDb, { id: row.id, aggregateType: "WHATSAPP_WEBHOOK", eventType: "whatsapp.webhook.received",
        aggregateId: hash, payload: row.payload, attempts: 1, leaseToken: "synthetic-lease" });
    };
    await expect(dispatch(conflicting.rawBody)).rejects.toThrow("WHATSAPP_INBOUND_PROCESSING_FAILED");
    expect((await db.whatsAppInboundMessage.findUniqueOrThrow({ where: { providerMessageId: id } })).processError).toBeNull();
    await expect(dispatch(matching.rawBody)).rejects.toThrow("WHATSAPP_INBOUND_PROCESSING_FAILED");
    expect((await db.whatsAppInboundMessage.findUniqueOrThrow({ where: { providerMessageId: id } })).processError)
      .toBe("INBOUND_PROCESSING_FAILED");
  });

  it("redacts but never completes a link while the feature is disabled", async () => {
    const principal = await seedEligible(address("link-disabled")); const target = phone();
    const token = await seedLink(principal.id, target);
    const payload = envelope(`wamid.identity-${run}-disabled`, target, `LINK ${token}`);
    vi.stubEnv("CUSTOMER_WHATSAPP_LINKING_ENABLED", "false");
    try {
      expect(await ingestVerifiedWhatsAppWebhook(db, payload)).toBe("accepted");
      expect(await db.commerceWhatsAppIdentity.findUnique({ where: { phoneE164: target } })).toBeNull();
      const receipt = await db.whatsAppWebhookReceipt.findUniqueOrThrow({ where: { payloadHash: createHash("sha256").update(payload.rawBody).digest("hex") } });
      expect(JSON.stringify(receipt.payload).includes(token)).toBe(false);
    } finally { vi.stubEnv("CUSTOMER_WHATSAPP_LINKING_ENABLED", "true"); }
  });

  it("never links on a bad signature or a foreign configured account", async () => {
    const principal = await seedEligible(address("signature")); const target = phone();
    const token = await seedLink(principal.id, target);
    const payload = envelope(`wamid.identity-${run}-bad-signature`, target, `LINK ${token}`);
    expect(await rejected(ingestVerifiedWhatsAppWebhook(db, { ...payload, signatureHeader: `sha256=${"0".repeat(64)}` }))).toBe(true);
    expect(await rejected(ingestVerifiedWhatsAppWebhook(db, { ...payload, wabaId: "999999999999999" }))).toBe(true);
    expect(await db.whatsAppWebhookReceipt.findUnique({ where: { payloadHash: createHash("sha256").update(payload.rawBody).digest("hex") } })).toBeNull();
    expect(await db.commerceWhatsAppIdentity.findUnique({ where: { phoneE164: target } })).toBeNull();
  });

  it("does not link or mark a different sender's row processed on provider-ID collision", async () => {
    const principal = await seedEligible(address("collision"));
    const target = phone(); const prior = phone(); const token = await seedLink(principal.id, target);
    const id = `wamid.identity-${run}-collision`; messageIds.add(id);
    await db.whatsAppInboundMessage.create({ data: { providerMessageId: id, fromE164: prior, kind: "text", text: "synthetic prior message",
      providerTimestamp: new Date(1795881600 * 1000) } });
    try { await ingestVerifiedWhatsAppWebhook(db, envelope(id, target, `LINK ${token}`)); } catch { /* rollback is safe */ }
    expect(await db.whatsAppInboundMessage.findUniqueOrThrow({ where: { providerMessageId: id } })).toMatchObject({
      fromE164: prior, text: "synthetic prior message", processedAt: null,
    });
    expect(await db.commerceWhatsAppIdentity.findUnique({ where: { phoneE164: target } })).toBeNull();
  });

  it("does not acknowledge an already-processed provider-ID collision with different content", async () => {
    const prior = phone(); const target = phone(); const id = `wamid.identity-${run}-processed`; messageIds.add(id);
    await db.whatsAppInboundMessage.create({ data: { providerMessageId: id, fromE164: prior, kind: "text", text: "synthetic prior message",
      providerTimestamp: new Date(1795881600 * 1000), processedAt: new Date() } });
    const payload = envelope(id, target, "different synthetic message");
    expect(await ingestVerifiedWhatsAppWebhook(db, payload)).toBe("accepted");
    const hash = createHash("sha256").update(payload.rawBody).digest("hex");
    const row = await db.outboxEvent.findFirstOrThrow({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: hash } });
    const outcome = await rejected(dispatchOutboxEvent(db, { id: row.id, aggregateType: "WHATSAPP_WEBHOOK", eventType: "whatsapp.webhook.received",
      aggregateId: hash, payload: row.payload, attempts: 1, leaseToken: "synthetic-lease" }));
    expect(outcome).toBe(true);
  });

  it("does not link from the wrong sender or an expired challenge", async () => {
    const principal = await seedEligible(address("sender-expiry"));
    const target = phone(); const wrong = phone(); const token = await seedLink(principal.id, target);
    await ingestVerifiedWhatsAppWebhook(db, envelope(`wamid.identity-${run}-wrong-sender`, wrong, `LINK ${token}`));
    expect(await db.commerceWhatsAppIdentity.findUnique({ where: { phoneE164: target } })).toBeNull();
    const expiredPhone = phone(); const expired = await seedLink(principal.id, expiredPhone, new Date(Date.now() - 1000));
    await ingestVerifiedWhatsAppWebhook(db, envelope(`wamid.identity-${run}-expired`, expiredPhone, `LINK ${expired}`));
    expect(await db.commerceWhatsAppIdentity.findUnique({ where: { phoneE164: expiredPhone } })).toBeNull();
  });

  it("limits a known token presented repeatedly from the wrong sender", async () => {
    const principal = await seedEligible(address("wrong-sender-limit"));
    const target = phone(); const wrong = phone(); const token = await seedLink(principal.id, target);
    for (let i = 0; i < 5; i += 1) {
      await ingestVerifiedWhatsAppWebhook(db, envelope(`wamid.identity-${run}-wrong-${i}`, wrong, `LINK ${token}`));
    }
    const digest = createHash("sha256").update(token).digest("hex");
    expect((await db.commerceWhatsAppLinkChallenge.findUniqueOrThrow({ where: { tokenHash: digest } })).attempts).toBe(5);
    await ingestVerifiedWhatsAppWebhook(db, envelope(`wamid.identity-${run}-after-wrong`, target, `LINK ${token}`));
    expect(await db.commerceWhatsAppIdentity.findUnique({ where: { phoneE164: target } })).toBeNull();
  });

  it.each(["revokedAt", "rotatedAt", "expiresAt"] as const)("refuses a link after its issuing session's %s changes", async (field) => {
    const principal = await seedEligible(address(`session-${field}`));
    const target = phone(); const token = await seedLink(principal.id, target);
    const digest = createHash("sha256").update(token).digest("hex");
    const challenge = await db.commerceWhatsAppLinkChallenge.findUniqueOrThrow({ where: { tokenHash: digest } });
    await db.commerceSession.update({ where: { id: challenge.sessionId }, data: { [field]: new Date(Date.now() - 1000) } });
    await ingestVerifiedWhatsAppWebhook(db, envelope(`wamid.identity-${run}-session-${field}`, target, `LINK ${token}`));
    expect(await db.commerceWhatsAppIdentity.findUnique({ where: { phoneE164: target } })).toBeNull();
  });

  it("waits for an in-flight session revocation before completing a link", async () => {
    const principal = await seedEligible(address("revocation-race"));
    const target = phone(); const token = await seedLink(principal.id, target);
    const digest = createHash("sha256").update(token).digest("hex");
    const challenge = await db.commerceWhatsAppLinkChallenge.findUniqueOrThrow({ where: { tokenHash: digest } });
    const holderDb = namedClient(`identity_${run}_revoke_holder`); const waiterName = `identity_${run}_revoke_waiter`;
    const waiterDb = namedClient(waiterName);
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let announce!: (pid: number) => void; const ready = new Promise<number>((resolve) => { announce = resolve; });
    const revoking = holderDb.$transaction(async (tx) => {
      await tx.commerceSession.update({ where: { id: challenge.sessionId }, data: { revokedAt: new Date() } });
      const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      announce(row.pid); await held;
    }, { timeout: 15_000 });
    let receiving: Promise<unknown> | undefined; let finished = false;
    try {
      const pid = await Promise.race([ready, revoking.then(() => { throw new Error("Revocation ended before locking"); })]);
      receiving = ingestVerifiedWhatsAppWebhook(waiterDb, envelope(`wamid.identity-${run}-revocation-race`, target, `LINK ${token}`))
        .finally(() => { finished = true; });
      await waitForBlockedClient(waiterName, pid, () => finished);
      release(); await revoking;
      expect(await receiving).toBe("accepted");
      expect(await db.commerceWhatsAppIdentity.findUnique({ where: { phoneE164: target } })).toBeNull();
    } finally {
      release(); await Promise.allSettled([revoking, ...(receiving ? [receiving] : [])]);
      await Promise.all([holderDb.$disconnect(), waiterDb.$disconnect()]);
    }
  }, 20_000);

  it("refuses a link if its session expires while waiting for the principal lock", async () => {
    const principal = await seedEligible(address("link-expiry-lock")); const target = phone(); const token = await seedLink(principal.id, target);
    const digest = createHash("sha256").update(token).digest("hex");
    const challenge = await db.commerceWhatsAppLinkChallenge.findUniqueOrThrow({ where: { tokenHash: digest } });
    const holderDb = namedClient(`identity_${run}_link_expiry_holder`); const waiterName = `identity_${run}_link_expiry_waiter`;
    const waiterDb = namedClient(waiterName);
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let announce!: (value: { pid: number; expiresAt: Date }) => void;
    const ready = new Promise<{ pid: number; expiresAt: Date }>((resolve) => { announce = resolve; });
    const holding = holderDb.$transaction(async (tx) => {
      await lockCustomerWhatsAppLinks(tx, principal.id);
      const expiresAt = new Date(Date.now() + 5000);
      await db.commerceSession.update({ where: { id: challenge.sessionId }, data: { expiresAt } });
      const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      announce({ pid: row.pid, expiresAt }); await held;
    }, { timeout: 15_000 });
    let receiving: Promise<unknown> | undefined; let finished = false;
    try {
      const { pid, expiresAt } = await Promise.race([ready, holding.then(() => { throw new Error("Link expiry fixture ended before locking"); })]);
      expect(Date.now()).toBeLessThan(expiresAt.getTime());
      receiving = ingestVerifiedWhatsAppWebhook(waiterDb, envelope(`wamid.identity-${run}-link-expiry-lock`, target, `LINK ${token}`))
        .finally(() => { finished = true; });
      await waitForBlockedClient(waiterName, pid, () => finished);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiresAt.getTime() - Date.now() + 100)));
      release(); await holding;
      expect(await receiving).toBe("accepted");
      expect(await db.commerceWhatsAppIdentity.findUnique({ where: { phoneE164: target } })).toBeNull();
    } finally {
      release(); await Promise.allSettled([holding, ...(receiving ? [receiving] : [])]);
      await Promise.all([holderDb.$disconnect(), waiterDb.$disconnect()]);
    }
  }, 20_000);

  it("refuses a challenge whose session belongs to a different principal", async () => {
    const principal = await seedEligible(address("session-owner")); const other = await seedEligible(address("session-other"));
    const target = phone(); const otherPhone = phone();
    const token = await seedLink(principal.id, target); const otherToken = await seedLink(other.id, otherPhone);
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const otherChallenge = await db.commerceWhatsAppLinkChallenge.findUniqueOrThrow({ where: { tokenHash: createHash("sha256").update(otherToken).digest("hex") } });
    await db.commerceWhatsAppLinkChallenge.update({ where: { tokenHash }, data: { sessionId: otherChallenge.sessionId } });
    await ingestVerifiedWhatsAppWebhook(db, envelope(`wamid.identity-${run}-mismatched-session`, target, `LINK ${token}`));
    expect(await db.commerceWhatsAppIdentity.findUnique({ where: { phoneE164: target } })).toBeNull();
  });

  it("does not disclose ownership at issuance or transfer a revoked phone on completion", async () => {
    const owner = await seedEligible(address("phone-owner")); const other = await seedEligible(address("phone-claimant"));
    const target = phone();
    await db.commerceWhatsAppIdentity.create({ data: { principalId: owner.id, phoneE164: target,
      verifiedAt: new Date(Date.now() - 1000), revokedAt: new Date() } });
    const sessionToken = createCommerceSessionToken();
    await db.commerceSession.create({ data: { principalId: other.id, tokenHash: hashCommerceSessionToken(sessionToken),
      assurance: "PASSWORDLESS_VERIFIED", authenticatedAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() + 600_000) } });
    const { message } = await createCustomerWhatsAppLink(db, sessionToken, target);
    expect(/^LINK [A-Za-z0-9_-]{32}$/.test(message)).toBe(true);
    expect(await ingestVerifiedWhatsAppWebhook(db, envelope(`wamid.identity-${run}-owned`, target, message))).toBe("accepted");
    expect(await db.commerceWhatsAppIdentity.findUniqueOrThrow({ where: { phoneE164: target } })).toMatchObject({
      principalId: owner.id, revokedAt: expect.any(Date),
    });
  });

  it("does not complete a previously minted link for a suspended principal", async () => {
    const principal = await seedEligible(address("suspended"));
    const target = phone(); const token = await seedLink(principal.id, target);
    await db.commercePrincipal.update({ where: { id: principal.id }, data: { status: "SUSPENDED", suspendedAt: new Date() } });
    expect(await ingestVerifiedWhatsAppWebhook(db, envelope(`wamid.identity-${run}-suspended`, target, `LINK ${token}`))).toBe("accepted");
    expect(await db.commerceWhatsAppIdentity.findUnique({ where: { phoneE164: target } })).toBeNull();
  });

  it("returns the same request response for known and unknown mailboxes", async () => {
    const known = address("http-known"); const unknown = address("http-unknown");
    await seedEligible(known); registerEmail(unknown);
    vi.doMock("@/lib/db", () => ({ db }));
    const { POST: request } = await import("../../app/api/customer/auth/request/route");
    const timestamp = String(Math.floor(Date.now() / 1000)); const ip = fixtureIp(known);
    const signature = createHmac("sha256", "synthetic-signed-proxy-secret-3333333333333333").update(`${timestamp}.${ip}`).digest("hex");
    const headers = { origin: "https://fixture.example.invalid", "content-type": "application/json", "x-jata-client-ip": ip,
      "x-jata-client-ip-timestamp": timestamp, "x-jata-client-ip-signature": signature };
    const submit = (email: string) => request(new NextRequest("https://fixture.example.invalid/api/customer/auth/request", {
      method: "POST", headers, body: JSON.stringify({ email }),
    }));
    const knownResponse = await submit(known); const unknownResponse = await submit(unknown);
    expect(knownResponse.status).toBe(202); expect(unknownResponse.status).toBe(202);
    expect(await knownResponse.json()).toEqual(await unknownResponse.json());
    expect(await db.commerceExternalIdentity.findUnique({ where: { issuer_subject: { issuer: "urn:jata-foods:email", subject: emailHash(unknown) } } })).toBeNull();
  });

  it("requires a signed proxy IP and issues a secure, opaque cookie through the HTTP route", async () => {
    const email = address("http-verify"); const principal = await seedEligible(email);
    await seedEmailChallenge(email, "777777", new Date(Date.now() - 1000));
    vi.doMock("@/lib/db", () => ({ db }));
    const { POST: verify } = await import("../../app/api/customer/auth/verify/route");
    const { POST: request } = await import("../../app/api/customer/auth/request/route");
    const baseHeaders = { origin: "https://fixture.example.invalid", "content-type": "application/json" };
    const body = JSON.stringify({ email, code: "777777" });
    const unsigned = await verify(new NextRequest("https://fixture.example.invalid/api/customer/auth/verify", { method: "POST", headers: baseHeaders, body }));
    expect(unsigned.status).toBe(403);
    const timestamp = String(Math.floor(Date.now() / 1000)); const ip = fixtureIp(email);
    const signature = createHmac("sha256", "synthetic-signed-proxy-secret-3333333333333333").update(`${timestamp}.${ip}`).digest("hex");
    const headers = { ...baseHeaders, "x-jata-client-ip": ip, "x-jata-client-ip-timestamp": timestamp, "x-jata-client-ip-signature": signature };
    const oversized = await request(new NextRequest("https://fixture.example.invalid/api/customer/auth/request", {
      method: "POST", headers: { ...headers, "content-length": "1" }, body: "x".repeat(8193),
    }));
    expect(oversized.status).toBe(400);
    const response = await verify(new NextRequest("https://fixture.example.invalid/api/customer/auth/verify", { method: "POST", headers, body }));
    expect(response.status).toBe(200);
    const responseBody = await response.json() as Record<string, unknown>;
    expect(responseBody).toMatchObject({ authenticated: true, accountStatus: "ACTIVE" });
    expect(responseBody).not.toHaveProperty("token");
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(/jata_customer_session=/.test(cookie)).toBe(true);
    expect(/HttpOnly/i.test(cookie) && /Secure/i.test(cookie) && /SameSite=Lax/i.test(cookie)).toBe(true);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await db.commerceSession.count({ where: { principalId: principal.id } })).toBe(1);
  });

  it("serializes an in-flight unlink before a verified inbound completion", async () => {
    const principal = await seedEligible(address("unlink-race")); const target = phone();
    const sessionToken = createCommerceSessionToken();
    await db.commerceSession.create({ data: { principalId: principal.id, tokenHash: hashCommerceSessionToken(sessionToken),
      assurance: "PASSWORDLESS_VERIFIED", authenticatedAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() + 600_000) } });
    await db.commerceWhatsAppIdentity.create({ data: { principalId: principal.id, phoneE164: target, verifiedAt: new Date() } });
    const { message } = await createCustomerWhatsAppLink(db, sessionToken, target);
    const holderDb = namedClient(`identity_${run}_unlink_holder`); const waiterName = `identity_${run}_unlink_waiter`;
    const waiterDb = namedClient(waiterName);
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let announce!: (pid: number) => void; const ready = new Promise<number>((resolve) => { announce = resolve; });
    const gated = { $transaction: <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) =>
      holderDb.$transaction((tx) => work(new Proxy(tx, { get(targetTx, key, receiver) {
        if (key !== "auditEvent") return Reflect.get(targetTx, key, receiver);
        return new Proxy(targetTx.auditEvent, { get(delegate, method, delegateReceiver) {
          const original = Reflect.get(delegate, method, delegateReceiver);
          if (method !== "create") return original;
          return async (...args: unknown[]) => {
            const result = await Reflect.apply(original, delegate, args);
            const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
            announce(row.pid); await held;
            return result;
          };
        } });
      } })), { timeout: 15_000 }) } as unknown as PrismaClient;
    const unlinking = unlinkCustomerWhatsApp(gated, sessionToken);
    let receiving: Promise<unknown> | undefined; let finished = false;
    try {
      const pid = await Promise.race([ready, unlinking.then(() => { throw new Error("Unlink ended before locking"); })]);
      receiving = ingestVerifiedWhatsAppWebhook(waiterDb, envelope(`wamid.identity-${run}-unlink-race`, target, message))
        .finally(() => { finished = true; });
      await waitForBlockedClient(waiterName, pid, () => finished);
      release(); expect(await unlinking).toBe(1);
      expect(await receiving).toBe("accepted");
      expect((await db.commerceWhatsAppIdentity.findUniqueOrThrow({ where: { phoneE164: target } })).revokedAt).toBeInstanceOf(Date);
    } finally {
      release(); await Promise.allSettled([unlinking, ...(receiving ? [receiving] : [])]);
      await Promise.all([holderDb.$disconnect(), waiterDb.$disconnect()]);
    }
  }, 20_000);

  it("unlink invalidates an outstanding link challenge rather than reactivating it", async () => {
    const principal = await seedEligible(address("unlink")); const target = phone();
    const sessionToken = createCommerceSessionToken();
    await db.commerceSession.create({ data: { principalId: principal.id, tokenHash: hashCommerceSessionToken(sessionToken),
      assurance: "PASSWORDLESS_VERIFIED", authenticatedAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() + 600_000) } });
    await db.commerceWhatsAppIdentity.create({ data: { principalId: principal.id, phoneE164: target, verifiedAt: new Date() } });
    vi.doMock("@/lib/db", () => ({ db }));
    const { POST: requestLink } = await import("../../app/api/customer/whatsapp/link/route");
    const { POST: unlink } = await import("../../app/api/customer/whatsapp/unlink/route");
    const headers = { origin: "https://fixture.example.invalid", "content-type": "application/json", cookie: `jata_customer_session=${sessionToken}` };
    const link = await requestLink(new NextRequest("https://fixture.example.invalid/api/customer/whatsapp/link", {
      method: "POST", headers, body: JSON.stringify({ phoneE164: target }),
    }));
    expect(link.status).toBe(200);
    const { message } = await link.json() as { message: string };
    expect(/^LINK [A-Za-z0-9_-]{32}$/.test(message)).toBe(true);
    const response = await unlink(new NextRequest("https://fixture.example.invalid/api/customer/whatsapp/unlink", { method: "POST", headers }));
    expect(response.status).toBe(200);
    expect((await db.commerceWhatsAppIdentity.findUniqueOrThrow({ where: { phoneE164: target } })).revokedAt).toBeInstanceOf(Date);
    expect(await ingestVerifiedWhatsAppWebhook(db, envelope(`wamid.identity-${run}-unlink`, target, message))).toBe("accepted");
    expect((await db.commerceWhatsAppIdentity.findUniqueOrThrow({ where: { phoneE164: target } })).revokedAt).toBeInstanceOf(Date);
  });
});
