import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The reviewed artifact is never permission to run DDL on a persistent DB. */
describe("customer identity review-only SQL", () => {
  const sql = readFileSync("prisma/review-only/customer-identity-linking.sql", "utf8");

  it("uses PostgreSQL-safe index identifiers matching Prisma's generated names", () => {
    expect(sql).toContain('CREATE INDEX "CommerceWhatsAppLinkChallenge_principalId_expiresAt_consume_idx"\n' +
      '  ON "CommerceWhatsAppLinkChallenge"("principalId", "expiresAt", "consumedAt");');
    expect(sql).toContain('CREATE INDEX "CommerceWhatsAppLinkChallenge_phoneE164_expiresAt_consumedA_idx"\n' +
      '  ON "CommerceWhatsAppLinkChallenge"("phoneE164", "expiresAt", "consumedAt");');
    expect(sql).toContain('CREATE INDEX "CommerceWhatsAppLinkChallenge_sessionId_expiresAt_consumedA_idx"\n' +
      '  ON "CommerceWhatsAppLinkChallenge"("sessionId", "expiresAt", "consumedAt");');
    expect(sql).toContain('FOREIGN KEY ("sessionId") REFERENCES "CommerceSession"("id")');
    const names = [...sql.matchAll(/CREATE (?:UNIQUE )?INDEX "([^"]+)"/g)].map((match) => match[1]);
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(Buffer.byteLength(name, "utf8")).toBeLessThanOrEqual(63);
  });

  it("remains explicitly review-only and additive", () => {
    expect(sql).toContain("REVIEW ONLY");
    expect(sql).not.toMatch(/^\s*(?:DROP|TRUNCATE|DELETE|UPDATE)\b/im);
  });
});
