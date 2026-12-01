import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { consumeSupplierIntakeRateLimit } from "./supplier-intake-rate-limit";
import { createCommerceSessionToken, hashCommerceSessionToken } from "./commerce-session-crypto";

const EMAIL_ISSUER = "urn:jata-foods:email";
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;

function hmac(value: string, pepper: string): string {
  if (Buffer.byteLength(pepper, "utf8") < 32) throw new Error("Authentication secret unavailable");
  return createHmac("sha256", pepper).update(value, "utf8").digest("hex");
}
export function normalizeCustomerEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Invalid email");
  return email;
}
async function sendChallengeEmail(email: string, code: string): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY?.trim() ?? "";
  const from = process.env.CUSTOMER_AUTH_EMAIL_FROM?.trim() ?? "";
  if (!apiKey || !from || !/^.+<[^<>]+>$/.test(from)) throw new Error("Email delivery is not configured");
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
export async function requestCustomerEmailChallenge(
  db: PrismaClient,
  input: { email: string; clientIp: string; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();
  const email = normalizeCustomerEmail(input.email);
  const ratePepper = process.env.CUSTOMER_AUTH_RATE_LIMIT_HMAC_PEPPER ?? "";
  const ipPepper = process.env.CUSTOMER_AUTH_IP_HMAC_PEPPER ?? "";
  const challengePepper = process.env.EMAIL_CHALLENGE_HMAC_PEPPER ?? "";
  if (Buffer.byteLength(ratePepper, "utf8") < 32 || Buffer.byteLength(ipPepper, "utf8") < 32 || Buffer.byteLength(challengePepper, "utf8") < 32) {
    throw new Error("Customer authentication is not configured");
  }
  const emailHash = hmac(`customer-email:${email}`, challengePepper);
  const ipHash = hmac(`customer-ip:${input.clientIp}`, ipPepper);
  const emailLimit = await consumeSupplierIntakeRateLimit(db, { keyHash: hmac(`customer-email-rate:${emailHash}`, ratePepper), now });
  const ipLimit = await consumeSupplierIntakeRateLimit(db, { keyHash: hmac(`customer-ip-rate:${ipHash}`, ratePepper), now });
  if (!emailLimit.allowed || !ipLimit.allowed) throw new Error("Rate limit exceeded");

  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const codeHash = hmac(`customer-login:${emailHash}:${code}`, challengePepper);
  const challenge = await db.commerceEmailLoginChallenge.create({
    data: { emailHash, codeHash, expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS), requestedIpHash: ipHash },
    select: { id: true },
  });
  try {
    await sendChallengeEmail(email, code);
  } catch (error) {
    await db.commerceEmailLoginChallenge.updateMany({
      where: { id: challenge.id, consumedAt: null }, data: { consumedAt: now },
    });
    throw error;
  }
}

export interface VerifiedCustomerLogin {
  token: string;
  principalId: string;
  expiresAt: Date;
  principalStatus: "ACTIVE" | "PENDING";
}
export async function verifyCustomerEmailChallenge(
  db: PrismaClient,
  input: { email: string; code: string; now?: Date },
): Promise<VerifiedCustomerLogin> {
  const now = input.now ?? new Date();
  const email = normalizeCustomerEmail(input.email);
  if (!/^\d{6}$/.test(input.code)) throw new Error("Invalid or expired code");
  const pepper = process.env.EMAIL_CHALLENGE_HMAC_PEPPER ?? "";
  const emailHash = hmac(`customer-email:${email}`, pepper);
  const codeHash = hmac(`customer-login:${emailHash}:${input.code}`, pepper);
  const token = createCommerceSessionToken();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);

  const result = await db.$transaction(async (tx) => {
    const challenge = await tx.commerceEmailLoginChallenge.findFirst({
      where: { emailHash, consumedAt: null, expiresAt: { gt: now }, attempts: { lt: MAX_ATTEMPTS } },
      orderBy: { createdAt: "desc" },
      select: { id: true, codeHash: true },
    });
    if (!challenge) return null;
    const expectedDigest = Buffer.from(challenge.codeHash, "hex");
    const suppliedDigest = Buffer.from(codeHash, "hex");
    if (expectedDigest.length !== suppliedDigest.length || !timingSafeEqual(expectedDigest, suppliedDigest)) {
      await tx.commerceEmailLoginChallenge.updateMany({
        where: { id: challenge.id, consumedAt: null, attempts: { lt: MAX_ATTEMPTS } },
        data: { attempts: { increment: 1 } },
      });
      return null;
    }
    const consumed = await tx.commerceEmailLoginChallenge.updateMany({
      where: { id: challenge.id, codeHash, consumedAt: null, expiresAt: { gt: now }, attempts: { lt: MAX_ATTEMPTS } },
      data: { consumedAt: now },
    });
    if (consumed.count !== 1) return null;

    let identity = await tx.commerceExternalIdentity.findUnique({
      where: { issuer_subject: { issuer: EMAIL_ISSUER, subject: emailHash } },
      select: { principalId: true, principal: { select: { id: true, kind: true, status: true } } },
    });
    if (!identity) {
      const principal = await tx.commercePrincipal.create({
        data: {
          kind: "CUSTOMER", status: "PENDING",
          identities: { create: { issuer: EMAIL_ISSUER, subject: emailHash, verifiedAt: now, assurance: "PASSWORDLESS_VERIFIED" } },
        },
        select: { id: true, kind: true, status: true },
      });
      identity = { principalId: principal.id, principal };
    }
    if (identity.principal.kind !== "CUSTOMER" ||
        (identity.principal.status !== "ACTIVE" && identity.principal.status !== "PENDING")) {
      throw new Error("Customer account is not eligible");
    }
    await tx.commerceSession.create({
      data: {
        principalId: identity.principalId, tokenHash: hashCommerceSessionToken(token),
        assurance: "PASSWORDLESS_VERIFIED", authenticatedAt: now, expiresAt,
      },
    });
    return { token, principalId: identity.principalId, expiresAt, principalStatus: identity.principal.status as "ACTIVE" | "PENDING" };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  if (!result) throw new Error("Invalid or expired code");
  return result;
}
