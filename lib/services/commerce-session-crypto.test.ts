import { describe, expect, it } from "vitest";
import {
  createCommerceSessionToken,
  hashCommerceSessionToken,
  isCommerceSessionToken,
} from "./commerce-session-crypto";

describe("commerce session token primitives", () => {
  it("creates high-entropy URL-safe tokens with the expected encoded length", () => {
    const first = createCommerceSessionToken();
    const second = createCommerceSessionToken();
    expect(isCommerceSessionToken(first)).toBe(true);
    expect(first).toHaveLength(43);
    expect(second).not.toBe(first);
  });

  it("persists a stable SHA-256 digest rather than the bearer token", () => {
    const token = createCommerceSessionToken();
    const digest = hashCommerceSessionToken(token);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).not.toBe(token);
    expect(hashCommerceSessionToken(token)).toBe(digest);
  });

  it("rejects malformed or non-string credentials before hashing", () => {
    for (const value of ["", "buyer:123", "a".repeat(42), "a".repeat(44), null, undefined, 123]) {
      expect(isCommerceSessionToken(value)).toBe(false);
      expect(() => hashCommerceSessionToken(value as string)).toThrow("Invalid commerce session token");
    }
  });
});
