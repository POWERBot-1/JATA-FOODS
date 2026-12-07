import { afterEach, describe, expect, it, vi } from "vitest";
import { MISSING_DATABASE_URL, resolveRuntimeDatabaseUrl } from "../db-url";

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe("Prisma database configuration", () => {
  it("does not select any database when DATABASE_URL is unset", async () => {
    delete process.env.DATABASE_URL;
    const { default: config } = await import("../../prisma.config");
    expect(config.datasource).toBeUndefined();
    expect(config.schema).toBe("prisma/schema.prisma");
  });

  it("treats blank DATABASE_URL as unconfigured", async () => {
    vi.stubEnv("DATABASE_URL", "  ");
    const { default: config } = await import("../../prisma.config");
    expect(config.datasource).toBeUndefined();
  });

  it("uses an explicitly configured URL", async () => {
    const url = "postgresql://synthetic:synthetic@database-not-configured.invalid:5432/synthetic";
    vi.stubEnv("DATABASE_URL", url);
    const { default: config } = await import("../../prisma.config");
    expect(config.datasource?.url).toBe(url);
  });

  it.each([undefined, "", "   "])("fails closed at runtime when DATABASE_URL is %s", (url) => {
    expect(resolveRuntimeDatabaseUrl(url)).toBe(MISSING_DATABASE_URL);
    expect(MISSING_DATABASE_URL).toContain(".invalid");
  });

  it("preserves a configured runtime URL", () => {
    const url = "postgresql://synthetic:synthetic@localhost:5432/synthetic";
    expect(resolveRuntimeDatabaseUrl(url)).toBe(url);
    expect(resolveRuntimeDatabaseUrl(`  ${url}  `)).toBe(url);
  });
});
