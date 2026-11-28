import { describe, expect, it } from "vitest";
import { hashSessionToken, isRecentMfaVerification } from "./staff-sessions";

describe("staff session primitives", () => {
  it("stores a one-way SHA-256 token digest rather than the bearer token", () => {
    const token = "a".repeat(64);
    const digest = hashSessionToken(token);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).not.toBe(token);
    expect(hashSessionToken(token)).toBe(digest);
  });

  it("accepts only recent non-future MFA verification timestamps", () => {
    const now = new Date("2026-11-28T12:00:00.000Z");
    expect(isRecentMfaVerification(new Date(now.getTime() - 60_000), now)).toBe(true);
    expect(isRecentMfaVerification(new Date(now.getTime() - 300_000), now)).toBe(true);
    expect(isRecentMfaVerification(new Date(now.getTime() - 300_001), now)).toBe(false);
    expect(isRecentMfaVerification(new Date(now.getTime() + 1), now)).toBe(false);
  });
});
