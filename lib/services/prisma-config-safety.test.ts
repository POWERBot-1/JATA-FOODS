import { afterEach, describe, expect, it, vi } from "vitest";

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
});
