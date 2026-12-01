import { createHash, randomBytes } from "node:crypto";

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Opaque buyer-session credential primitives only.
 *
 * These functions do not authenticate a person, create a principal, grant a
 * membership, issue a database session, or enable any HTTP route. Callers must
 * obtain a verified identity from a separately approved provider boundary.
 */
export function createCommerceSessionToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

/** Persist only this digest; return the raw token once through a secure cookie. */
export function hashCommerceSessionToken(token: string): string {
  if (!isCommerceSessionToken(token)) {
    throw new Error("Invalid commerce session token");
  }
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function isCommerceSessionToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}
