import { afterEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ code: "40001", queries: [] as string[], clients: 0, closed: 0 }));
vi.mock("pg", () => ({
  Client: class {
    constructor() { fake.clients += 1; }
    on() { return this; }
    async connect() { /* synthetic, no database */ }
    async end() { fake.closed += 1; }
    async query(sql: string) {
      fake.queries.push(sql);
      if (sql.includes("current_database()")) return { rows: [{ db: "jata_foods_ci", username: "ci" }], rowCount: 1 };
      if (sql.includes("FROM dual_commerce_demo.session")) throw Object.assign(new Error("synthetic failure"), { code: fake.code });
      return { rows: [], rowCount: 0 };
    }
  },
}));

import { confirmSyntheticWebsite, SyntheticCommerceRejected } from "./dual-commerce-demo.test-support";

afterEach(() => { vi.unstubAllEnvs(); fake.queries = []; fake.clients = 0; fake.closed = 0; });

function armSyntheticFixture() {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("JATA_FOODS_ENV", "test");
  vi.stubEnv("JATA_FOODS_INTEGRATION", "1");
  vi.stubEnv("ENABLE_DUAL_COMMERCE_DEMO", "true");
  vi.stubEnv("DATABASE_URL", "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public");
}
const context = { token: "a".repeat(64), cartId: `syn_cart_${"b".repeat(32)}` };
const input = { confirmationToken: "c".repeat(64), idempotencyKey: "d".repeat(32), explicitCustomerConfirmation: true as const };

describe("synthetic commerce transaction retry boundary", () => {
  it.each(["40001", "40P01"])("retries only definite %s aborts and refuses after exhaustion", async (code) => {
    armSyntheticFixture(); fake.code = code;
    await expect(confirmSyntheticWebsite(context, input)).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    expect(fake.clients).toBe(3);
    expect(fake.closed).toBe(3);
    expect(fake.queries.filter((query) => query === "BEGIN ISOLATION LEVEL SERIALIZABLE")).toHaveLength(3);
    expect(fake.queries.filter((query) => query === "ROLLBACK")).toHaveLength(3);
    expect(fake.queries).not.toContain("COMMIT");
  });

  it("does not retry or disguise an uncertain connection failure", async () => {
    armSyntheticFixture(); fake.code = "ECONNRESET";
    await expect(confirmSyntheticWebsite(context, input)).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(fake.clients).toBe(1);
    expect(fake.closed).toBe(1);
    expect(fake.queries.filter((query) => query === "ROLLBACK")).toHaveLength(1);
  });
});
