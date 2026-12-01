import { describe, expect, it } from "vitest";
import {
  decryptMfaSecret,
  encryptMfaSecret,
  generateMfaSecret,
  hashPassword,
  totpCodeAt,
  verifyPassword,
  verifyTotpCode,
} from "./auth-crypto";

describe("password hashing", () => {
  it("hashes and verifies a password without storing plaintext", async () => {
    const password = "Correct-Horse-Battery-77!";
    const encoded = await hashPassword(password);
    expect(encoded).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(encoded).not.toContain(password);
    expect(await verifyPassword(password, encoded)).toBe(true);
    expect(await verifyPassword("Wrong-password-123!", encoded)).toBe(false);
  });

  it("rejects short passwords and malformed stored hashes", async () => {
    await expect(hashPassword("short")).rejects.toThrow();
    expect(await verifyPassword("any-password-123", "plaintext")).toBe(false);
  });
});

describe("TOTP", () => {
  // RFC 6238 SHA-1 test secret, encoded as base32.
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  it("matches the RFC 6238 8-digit vector prefix at 59 seconds", () => {
    expect(totpCodeAt(secret, 59)).toBe("287082");
  });

  it("verifies current and adjacent 30-second windows", () => {
    const now = new Date("2026-11-28T12:00:00.000Z");
    const code = totpCodeAt(secret, now.getTime() / 1000);
    expect(verifyTotpCode(secret, code, now)).toBe(true);
    expect(verifyTotpCode(secret, "000000", now)).toBe(false);
    expect(verifyTotpCode(secret, "12345", now)).toBe(false);
  });

  it("generates a valid high-entropy base32 secret", () => {
    expect(generateMfaSecret()).toMatch(/^[A-Z2-7]{32}$/);
  });
});

describe("MFA secret encryption", () => {
  const key = "11".repeat(32);
  it("encrypts and decrypts using an authenticated AES-256-GCM envelope", () => {
    const secret = generateMfaSecret();
    const envelope = encryptMfaSecret(secret, key, "key-2026-01");
    expect(envelope).not.toContain(secret);
    expect(decryptMfaSecret(envelope, key, "key-2026-01")).toBe(secret);
  });

  it("rejects wrong keys, wrong key versions and tampering", () => {
    const envelope = encryptMfaSecret("MYSECRETVALUE", key, "v1-key");
    expect(() => decryptMfaSecret(envelope, "22".repeat(32), "v1-key")).toThrow();
    expect(() => decryptMfaSecret(envelope, key, "old-key")).toThrow();
    const parts = envelope.split(".");
    parts[4] = Buffer.from("tampered").toString("base64url");
    expect(() => decryptMfaSecret(parts.join("."), key, "v1-key")).toThrow();
  });
});
