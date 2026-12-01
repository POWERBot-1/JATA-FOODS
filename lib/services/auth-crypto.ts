import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";

function deriveKey(password: string, salt: Buffer, keyLength: number, options: { N: number; r: number; p: number; maxmem: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keyLength, options, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });
}
const PASSWORD_N = 1 << 15;
const PASSWORD_R = 8;
const PASSWORD_P = 1;
const PASSWORD_KEY_LENGTH = 64;
const PASSWORD_MAX_BYTES = 1024;
const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW = 1;
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(input: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of input) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

function base32Decode(input: string): Buffer {
  const normalized = input.toUpperCase().replace(/=+$/g, "").replace(/\s/g, "");
  if (!normalized || /[^A-Z2-7]/.test(normalized)) throw new Error("Invalid base32 secret");
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (const character of normalized) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

function hotp(secret: Buffer, counter: number): string {
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", secret).update(counterBuffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % (10 ** TOTP_DIGITS)).padStart(TOTP_DIGITS, "0");
}

export function generateMfaSecret(): string {
  return base32Encode(randomBytes(20));
}

/** Test/support helper; callers should not expose generated codes to end users. */
export function totpCodeAt(secretBase32: string, unixTimeSeconds: number): string {
  if (!Number.isFinite(unixTimeSeconds) || unixTimeSeconds < 0) throw new Error("Invalid timestamp");
  return hotp(base32Decode(secretBase32), Math.floor(unixTimeSeconds / TOTP_PERIOD_SECONDS));
}

/**
 * Return the matched moving counter so persistence can reject reuse of the
 * same TOTP step. The highest matching counter wins in the unlikely event
 * of a six-digit collision across adjacent windows.
 */
export function matchTotpCounter(
  secretBase32: string,
  submittedCode: string,
  now = new Date(),
): number | null {
  if (!/^\\d{6}$/.test(submittedCode) || !Number.isFinite(now.getTime())) return null;
  const currentCounter = Math.floor(now.getTime() / 1000 / TOTP_PERIOD_SECONDS);
  const submitted = Buffer.from(submittedCode, "ascii");
  const secret = base32Decode(secretBase32);
  let matchedCounter: number | null = null;

  for (let offset = -TOTP_WINDOW; offset <= TOTP_WINDOW; offset += 1) {
    const counter = currentCounter + offset;
    if (counter < 0) continue;
    const expected = Buffer.from(hotp(secret, counter), "ascii");
    if (timingSafeEqual(expected, submitted)) matchedCounter = counter;
  }
  return matchedCounter;
}

export function verifyTotpCode(
  secretBase32: string,
  submittedCode: string,
  now = new Date(),
): boolean {
  return matchTotpCounter(secretBase32, submittedCode, now) !== null;
}

/**
 * Store only this encoded scrypt hash. Never log passwords or encoded hashes.
 * Parameters are embedded so a future migration can upgrade the work factor.
 */
export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== "string" || Buffer.byteLength(password, "utf8") < 12 ||
      Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES) {
    throw new Error("Password must be 12–1024 UTF-8 bytes");
  }
  const salt = randomBytes(16);
  const derived = await deriveKey(password, salt, PASSWORD_KEY_LENGTH, {
    N: PASSWORD_N, r: PASSWORD_R, p: PASSWORD_P, maxmem: 64 * 1024 * 1024,
  }) as Buffer;
  return [
    "scrypt", PASSWORD_N, PASSWORD_R, PASSWORD_P,
    salt.toString("base64url"), derived.toString("base64url"),
  ].join("$");
}

export async function verifyPassword(password: string, encodedHash: string): Promise<boolean> {
  if (typeof password !== "string" || Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES) return false;
  const parts = encodedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (n !== PASSWORD_N || r !== PASSWORD_R || p !== PASSWORD_P) return false;

  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(parts[4], "base64url");
    expected = Buffer.from(parts[5], "base64url");
  } catch {
    return false;
  }
  if (salt.length !== 16 || expected.length !== PASSWORD_KEY_LENGTH) return false;
  const actual = await deriveKey(password, salt, expected.length, {
    N: n, r, p, maxmem: 64 * 1024 * 1024,
  }) as Buffer;
  return timingSafeEqual(actual, expected);
}

function decodeEncryptionKey(keyHex: string): Buffer {
  if (!/^[a-f0-9]{64}$/i.test(keyHex)) throw new Error("MFA encryption key must be 32-byte hex");
  return Buffer.from(keyHex, "hex");
}

/** AES-256-GCM envelope. Keep key material in a secret manager, never in the database. */
export function encryptMfaSecret(secret: string, keyHex: string, keyVersion: string): string {
  if (!secret || !keyVersion || keyVersion.length > 64) throw new Error("Invalid MFA encryption input");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", decodeEncryptionKey(keyHex), iv);
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", keyVersion, iv.toString("base64url"), tag.toString("base64url"),
    ciphertext.toString("base64url")].join(".");
}

export function decryptMfaSecret(envelope: string, keyHex: string, expectedKeyVersion: string): string {
  const parts = envelope.split(".");
  if (parts.length !== 5 || parts[0] !== "v1" || parts[1] !== expectedKeyVersion) {
    throw new Error("Unsupported MFA secret envelope");
  }
  const iv = Buffer.from(parts[2], "base64url");
  const tag = Buffer.from(parts[3], "base64url");
  const ciphertext = Buffer.from(parts[4], "base64url");
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error("Invalid MFA secret envelope");
  }
  const decipher = createDecipheriv("aes-256-gcm", decodeEncryptionKey(keyHex), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
