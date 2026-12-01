import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { consumeSupplierIntakeRateLimit } from "./supplier-intake-rate-limit";
import { createCommerceSessionToken, hashCommerceSessionToken } from "./commerce-session-crypto";

const EMAIL_ISSUER = "urn:jata-foods:email";
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;

type AuthSecrets = { challenge: string; ip: string; rate: string };

function authSecrets(): AuthSecrets {
  if (process.env.CUSTOMER_EMAIL_AUTH_ENABLED !== "true") throw new Error("Customer authentication is disabled");
  const secrets = {
    challenge: process.env.EMAIL_CHALLENGE_HMAC_PEPPER ?? "",
    ip: process.env.CUSTOMER_AUTH_IP_HMAC_PEPPER ?? "",
    rate: process.env.CUSTOMER_AUTH_RATE_LIMIT_HMAC_PEPPER ?? "",
  };
  const values = Object.values(secrets).map((value) => value.trim());
  const otherSecrets = [process.env.AUTH_RATE_LIMIT_PEPPER, process.env.TRUSTED_PROXY_IP_HMAC_SECRET,
    process.env.WHATSAPP_APP_SECRET, process.env.META_APP_SECRET, process.env.WHATSAPP_ACCESS_TOKEN,
    process.env.META_ACCESS_TOKEN, process.env.WHATSAPP_SYSTEM_USER_TOKEN, process.env.WHATSAPP_VERIFY_TOKEN,
    process.env.META_VERIFY_TOKEN, process.env.RESEND_API_KEY].filter((value): value is string => !!value?.trim()).map((value) => value.trim());
  if (values.some((value) => Buffer.byteLength(value, "utf8") < 32 || otherSecrets.includes(value)) ||
      new Set(values).size !== values.length) {
    throw new Error("Customer authentication is not configured");
  }
  return secrets;
}

function hmac(value: string, pepper: string): string {
  return createHmac("sha256", pepper).update(value, "utf8").digest("hex");
}

export function normalizeCustomerEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Invalid email");
  return email;
}

/** The caller must obtain this address from the signed proxy assertion, not an untrusted forwarding header. */
function normalizeClientIp(value: string): string {
  const version = isIP(value);
  if (version === 4) return value;
  if (version === 6) {
    // Canonicalize equivalent IPv6 spellings and IPv4-mapped IPv6 addresses.
    // Otherwise one proxy's IPv4 and another's mapped IPv6 representation
    // could give the same client two independent rate buckets.
    const hostname = new URL(`http://[${value}]/`).hostname.slice(1, -1).toLowerCase();
    const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(hostname);
    if (mapped) {
      const high = Number.parseInt(mapped[1], 16); const low = Number.parseInt(mapped[2], 16);
      return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
    }
    return hostname;
  }
  throw new Error("Customer authentication is unavailable");
}

async function applyRateLimits(
  db: PrismaClient,
  input: { emailHash: string; clientIp: string; secrets: AuthSecrets; action: "request" | "verify"; now: Date },
): Promise<string> {
  const ipHash = hmac(`customer-ip:${normalizeClientIp(input.clientIp)}`, input.secrets.ip);
  const emailKey = hmac(`customer-${input.action}-email-rate:${input.emailHash}`, input.secrets.rate);
  const ipKey = hmac(`customer-${input.action}-ip-rate:${ipHash}`, input.secrets.rate);
  const emailLimit = await consumeSupplierIntakeRateLimit(db, { keyHash: emailKey, now: input.now });
  const ipLimit = await consumeSupplierIntakeRateLimit(db, { keyHash: ipKey, now: input.now });
  if (!emailLimit.allowed || !ipLimit.allowed) throw new Error("Customer authentication is unavailable");
  return ipHash;
}

async function lockEmail(tx: Prisma.TransactionClient, emailHash: string): Promise<void> {
  // Requests and verifications for one mailbox must observe the same newest
  // challenge, even when separate application instances race.
  const key = `customer-email-auth.v1:${emailHash}`;
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0)) IS NULL`);
}

async function checkedTime(tx: Prisma.TransactionClient, override?: Date): Promise<Date> {
  if (override) {
    if (!Number.isFinite(override.getTime())) throw new Error("Invalid authentication timestamp");
    return override;
  }
  const [row] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
  if (!row || !(row.now instanceof Date) || !Number.isFinite(row.now.getTime())) throw new Error("Authentication clock unavailable");
  return row.now;
}

function emailDeliveryConfiguration(): { apiKey: string; from: string } {
  const apiKey = process.env.RESEND_API_KEY?.trim() ?? "";
  const from = process.env.CUSTOMER_AUTH_EMAIL_FROM?.trim() ?? "";
  if (!apiKey || !from || !/^.+<[^<>]+>$/.test(from)) throw new Error("Email delivery is not configured");
  return { apiKey, from };
}

async function sendChallengeEmail(email: string, code: string, { apiKey, from }: { apiKey: string; from: string }): Promise<void> {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from, to: [email], subject: "Your JATA FOODS sign-in code",
      text: `Your JATA FOODS verification code is ${code}. It expires in 10 minutes. If you did not request this code, ignore this email.`,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Email delivery failed");
}

/** Does not create an account or convey whether the mailbox has an eligible identity. */
export async function requestCustomerEmailChallenge(
  db: PrismaClient,
  input: { email: string; clientIp: string; now?: Date },
): Promise<void> {
  const email = normalizeCustomerEmail(input.email);
  const secrets = authSecrets();
  const delivery = emailDeliveryConfiguration();
  const rateNow = input.now ?? new Date();
  if (!Number.isFinite(rateNow.getTime())) throw new Error("Invalid authentication timestamp");
  const emailHash = hmac(`customer-email:${email}`, secrets.challenge);
  const ipHash = await applyRateLimits(db, { emailHash, clientIp: input.clientIp, secrets, action: "request", now: rateNow });
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const codeHash = hmac(`customer-login:${emailHash}:${code}`, secrets.challenge);

  const challenge = await db.$transaction(async (tx) => {
    await lockEmail(tx, emailHash);
    const now = await checkedTime(tx, input.now);
    const latest = await tx.commerceEmailLoginChallenge.findFirst({ where: { emailHash },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { createdAt: true } });
    // A cooldown is deliberately indistinguishable from a successful request.
    if (latest && now.getTime() - latest.createdAt.getTime() < RESEND_COOLDOWN_MS) return null;
    await tx.commerceEmailLoginChallenge.updateMany({ where: { emailHash, consumedAt: null }, data: { consumedAt: now } });
    const created = await tx.commerceEmailLoginChallenge.create({ data: { emailHash, codeHash, createdAt: now,
      expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS), requestedIpHash: ipHash }, select: { id: true } });
    await tx.auditEvent.create({ data: { action: "CUSTOMER_EMAIL_CHALLENGE_REQUESTED", entityType: "CommerceEmailLoginChallenge",
      entityId: created.id, metadata: { channel: "EMAIL" } } });
    return created;
  });
  if (!challenge) return;
  try {
    await sendChallengeEmail(email, code, delivery);
  } catch (error) {
    // Attempt to invalidate only this challenge, not a newer request. A
    // provider timeout can be ambiguous, and a database failure here leaves
    // an unresolved challenge until expiry; operational reconciliation is a
    // release gate, not a guarantee made by this compensating update.
    await db.commerceEmailLoginChallenge.updateMany({ where: { id: challenge.id, consumedAt: null }, data: { consumedAt: new Date() } });
    throw error;
  }
}

export interface VerifiedCustomerLogin {
  token: string;
  principalId: string;
  expiresAt: Date;
  principalStatus: "ACTIVE";
}

/** Only an existing, active and previously verified customer mapping is eligible. */
export async function verifyCustomerEmailChallenge(
  db: PrismaClient,
  input: { email: string; code: string; clientIp: string; now?: Date },
): Promise<VerifiedCustomerLogin> {
  const email = normalizeCustomerEmail(input.email);
  if (!/^\d{6}$/.test(input.code)) throw new Error("Invalid or expired code");
  const secrets = authSecrets();
  const rateNow = input.now ?? new Date();
  if (!Number.isFinite(rateNow.getTime())) throw new Error("Invalid authentication timestamp");
  const emailHash = hmac(`customer-email:${email}`, secrets.challenge);
  const codeHash = hmac(`customer-login:${emailHash}:${input.code}`, secrets.challenge);
  await applyRateLimits(db, { emailHash, clientIp: input.clientIp, secrets, action: "verify", now: rateNow });
  const token = createCommerceSessionToken();

  const result = await db.$transaction(async (tx) => {
    await lockEmail(tx, emailHash);
    // The newest row is selected even if consumed, expired or locked out. An
    // older code can never become valid again after the newest one is spent.
    const challenges = await tx.$queryRaw<Array<{ id: string; codeHash: string; attempts: number;
      expiresAt: Date; consumedAt: Date | null; createdAt: Date }>>`
      SELECT id, "codeHash", attempts, "expiresAt", "consumedAt", "createdAt" FROM "CommerceEmailLoginChallenge"
      WHERE "emailHash" = ${emailHash} ORDER BY "createdAt" DESC, id DESC LIMIT 2 FOR UPDATE`;
    const challenge = challenges[0];
    const now = await checkedTime(tx, input.now);
    // Legacy simultaneous requests can have indistinguishable millisecond
    // timestamps; never guess which of those credentials was newest.
    if (!challenge || (challenges[1] && challenges[1].createdAt.getTime() === challenge.createdAt.getTime()) ||
        challenge.consumedAt || challenge.expiresAt <= now || challenge.attempts >= MAX_ATTEMPTS) return null;
    const validHash = /^[a-f0-9]{64}$/.test(challenge.codeHash);
    const expectedDigest = validHash ? Buffer.from(challenge.codeHash, "hex") : Buffer.alloc(32);
    const suppliedDigest = Buffer.from(codeHash, "hex");
    const matches = timingSafeEqual(expectedDigest, suppliedDigest) && validHash;
    if (!matches) {
      const changed = await tx.commerceEmailLoginChallenge.updateMany({ where: { id: challenge.id, consumedAt: null,
        expiresAt: { gt: now }, attempts: { lt: MAX_ATTEMPTS } }, data: { attempts: { increment: 1 } } });
      if (changed.count === 1) await tx.auditEvent.create({ data: { action: "CUSTOMER_EMAIL_CHALLENGE_REJECTED",
        entityType: "CommerceEmailLoginChallenge", entityId: challenge.id, metadata: { reason: "INVALID_CODE" } } });
      // Returning, rather than throwing, commits the increment and its audit.
      return null;
    }
    const consumed = await tx.commerceEmailLoginChallenge.updateMany({ where: { id: challenge.id, codeHash,
      consumedAt: null, expiresAt: { gt: now }, attempts: { lt: MAX_ATTEMPTS } }, data: { consumedAt: now } });
    if (consumed.count !== 1) return null;

    // The initial identity lookup is only a hint. Lock principal first (the
    // parent of the mapping), then lock and re-read the mapping so concurrent
    // identity removal or reassignment cannot authorize from a stale snapshot.
    const hint = await tx.commerceExternalIdentity.findUnique({ where: { issuer_subject: { issuer: EMAIL_ISSUER, subject: emailHash } },
      select: { principalId: true } });
    if (!hint) return null;
    const [principal] = await tx.$queryRaw<Array<{ id: string; kind: string; status: string; suspendedAt: Date | null; revokedAt: Date | null }>>`
      SELECT id, kind::text AS kind, status::text AS status, "suspendedAt", "revokedAt"
      FROM "CommercePrincipal" WHERE id = ${hint.principalId} FOR SHARE`;
    if (!principal) return null;
    const [identity] = await tx.$queryRaw<Array<{ principalId: string; verifiedAt: Date }>>`
      SELECT "principalId", "verifiedAt" FROM "CommerceExternalIdentity"
      WHERE issuer = ${EMAIL_ISSUER} AND subject = ${emailHash} FOR SHARE`;
    const authenticatedAt = await checkedTime(tx, input.now);
    if (!identity || identity.principalId !== principal.id || principal.kind !== "CUSTOMER" || principal.status !== "ACTIVE" ||
        principal.suspendedAt || principal.revokedAt || challenge.expiresAt <= authenticatedAt ||
        identity.verifiedAt > challenge.createdAt || identity.verifiedAt > authenticatedAt) return null;
    const expiresAt = new Date(authenticatedAt.getTime() + SESSION_TTL_MS);
    await tx.commerceSession.create({ data: { principalId: principal.id, tokenHash: hashCommerceSessionToken(token),
      assurance: "PASSWORDLESS_VERIFIED", authenticatedAt, expiresAt } });
    await tx.auditEvent.create({ data: { action: "CUSTOMER_EMAIL_AUTHENTICATED", entityType: "CommercePrincipal", entityId: principal.id,
      metadata: { assurance: "PASSWORDLESS_VERIFIED" } } });
    const finalNow = await checkedTime(tx, input.now);
    if (challenge.expiresAt <= finalNow) throw new Error("Invalid or expired code");
    return { token, principalId: principal.id, expiresAt, principalStatus: "ACTIVE" as const };
  }, { maxWait: 5000, timeout: 20_000 });
  if (!result) throw new Error("Invalid or expired code");
  return result;
}
