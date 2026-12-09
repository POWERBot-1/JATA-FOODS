import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@/generated/prisma/client";

const TRANSACTION_TTL_MS = 5 * 60 * 1000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const AAD = Buffer.from("jata-customer-oidc-login:v1", "utf8");

export interface CustomerOidcTransactionSecrets {
  nonce: string;
  codeVerifier: string;
  purpose?: "LOGIN" | "STEP_UP";
  sessionId?: string;
}

export interface CreatedCustomerOidcTransaction {
  expiresAt: Date;
}

export class CustomerOidcTransactionRejectedError extends Error {
  constructor() {
    super("Customer identity transaction is invalid or expired");
    this.name = "CustomerOidcTransactionRejectedError";
  }
}

function tokenHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function encryptionKey(): Buffer {
  const configured = process.env.CUSTOMER_OIDC_TRANSACTION_ENCRYPTION_KEY ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(configured)) {
    throw new CustomerOidcTransactionRejectedError();
  }
  const key = Buffer.from(configured, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== configured) {
    throw new CustomerOidcTransactionRejectedError();
  }
  return key;
}

function encryptSecrets(secrets: CustomerOidcTransactionSecrets): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(AAD);
  const plaintext = Buffer.from(JSON.stringify(secrets), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url")].join(".");
}

function decryptSecrets(value: string): CustomerOidcTransactionSecrets {
  const [version, ivValue, tagValue, ciphertextValue, extra] = value.split(".");
  if (version !== "v1" || !ivValue || !tagValue || !ciphertextValue || extra !== undefined) {
    throw new CustomerOidcTransactionRejectedError();
  }
  try {
    const iv = Buffer.from(ivValue, "base64url");
    const tag = Buffer.from(tagValue, "base64url");
    const ciphertext = Buffer.from(ciphertextValue, "base64url");
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length > 2048) {
      throw new CustomerOidcTransactionRejectedError();
    }
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const parsed: unknown = JSON.parse(plaintext.toString("utf8"));
    if (!parsed || typeof parsed !== "object" ||
        typeof (parsed as Record<string, unknown>).nonce !== "string" ||
        typeof (parsed as Record<string, unknown>).codeVerifier !== "string") {
      throw new CustomerOidcTransactionRejectedError();
    }
    const secrets = parsed as CustomerOidcTransactionSecrets;
    if (!TOKEN_PATTERN.test(secrets.nonce) || !TOKEN_PATTERN.test(secrets.codeVerifier) ||
        (secrets.purpose !== undefined && secrets.purpose !== "LOGIN" && secrets.purpose !== "STEP_UP") ||
        (secrets.purpose === "STEP_UP" && (typeof secrets.sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(secrets.sessionId))) ||
        (secrets.purpose !== "STEP_UP" && secrets.sessionId !== undefined)) {
      throw new CustomerOidcTransactionRejectedError();
    }
    return secrets;
  } catch {
    throw new CustomerOidcTransactionRejectedError();
  }
}

/**
 * Persists only hashes of state/browser binding. The PKCE verifier and nonce
 * are AES-256-GCM encrypted at rest using a dedicated 32-byte server secret.
 */
export async function createCustomerOidcLoginTransaction(
  db: PrismaClient,
  input: {
    state: string;
    browserBinding: string;
    secrets: CustomerOidcTransactionSecrets;
  },
  now = new Date(),
): Promise<CreatedCustomerOidcTransaction> {
  if (!TOKEN_PATTERN.test(input.state) || !TOKEN_PATTERN.test(input.browserBinding) ||
      !TOKEN_PATTERN.test(input.secrets.nonce) || !TOKEN_PATTERN.test(input.secrets.codeVerifier) ||
      (input.secrets.purpose !== undefined && input.secrets.purpose !== "LOGIN" && input.secrets.purpose !== "STEP_UP") ||
      (input.secrets.purpose === "STEP_UP" && (typeof input.secrets.sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.secrets.sessionId))) ||
      (input.secrets.purpose !== "STEP_UP" && input.secrets.sessionId !== undefined) ||
      !Number.isFinite(now.getTime())) {
    throw new CustomerOidcTransactionRejectedError();
  }

  const expiresAt = new Date(now.getTime() + TRANSACTION_TTL_MS);
  await db.customerOidcLoginTransaction.deleteMany({ where: { expiresAt: { lte: now } } });
  await db.customerOidcLoginTransaction.create({
    data: {
      stateHash: tokenHash(input.state),
      browserBindingHash: tokenHash(input.browserBinding),
      encryptedSecrets: encryptSecrets(input.secrets),
      expiresAt,
    },
    select: { id: true },
  });
  return { expiresAt };
}

/**
 * Atomically consumes one unexpired state/browser-bound transaction.
 * Competing callback requests cannot both obtain the encrypted PKCE secrets.
 */
export async function consumeCustomerOidcLoginTransaction(
  db: PrismaClient,
  input: { state: string; browserBinding: string },
  now = new Date(),
): Promise<CustomerOidcTransactionSecrets | null> {
  if (!TOKEN_PATTERN.test(input.state) || !TOKEN_PATTERN.test(input.browserBinding) ||
      !Number.isFinite(now.getTime())) return null;

  return db.$transaction(async (tx) => {
    const claimed = await tx.customerOidcLoginTransaction.updateMany({
      where: {
        stateHash: tokenHash(input.state),
        browserBindingHash: tokenHash(input.browserBinding),
        consumedAt: null,
        expiresAt: { gt: now },
      },
      data: { consumedAt: now },
    });
    if (claimed.count !== 1) return null;

    const record = await tx.customerOidcLoginTransaction.findUnique({
      where: { stateHash: tokenHash(input.state) },
      select: { encryptedSecrets: true },
    });
    if (!record) return null;
    return decryptSecrets(record.encryptedSecrets);
  });
}
