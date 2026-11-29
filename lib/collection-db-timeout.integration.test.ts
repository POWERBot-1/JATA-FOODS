import { afterAll, describe, expect, it } from "vitest";
import { collectionDb } from "./collection-db-node";

const disposable = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === disposable;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable collection database required in CI");

describe.skipIf(!enabled)("collection PostgreSQL statement timeout", () => {
  afterAll(async () => { await collectionDb().$disconnect(); });
  it("sets a server-side timeout, aborts a slow SQL statement, and recovers", async () => {
    const db = collectionDb();
    const config = await db.$queryRaw<Array<{ statement_timeout: string }>>`SHOW statement_timeout`;
    expect(config[0]?.statement_timeout).toBe("6500ms");
    const start = Date.now();
    let failure: unknown;
    try { await db.$executeRaw`SELECT pg_sleep(8)`; } catch (error) { failure = error; }
    expect(failure).toBeDefined();
    expect(String(failure)).toMatch(/statement timeout/i);
    expect(Date.now() - start).toBeGreaterThanOrEqual(5500);
    expect(Date.now() - start).toBeLessThan(10000);
    const result = await db.$queryRaw<Array<{ value: number }>>`SELECT 1::int AS value`;
    expect(result[0]?.value).toBe(1);
  }, 15000);
});
