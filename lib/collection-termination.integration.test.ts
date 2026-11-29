import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { collectionDb } from "./collection-db-node";
import { boundedCollectionRead, CollectionReadBusy } from "./collection-read-boundary";
import { collectionReadDiagnostics } from "./collection-read-limit";

const disposable = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === disposable;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable collection database required in CI");
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>, milliseconds: number) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) { if (await check()) return true; await delay(50); }
  return check();
}

describe.skipIf(!enabled)("collection operation termination on disposable PostgreSQL", () => {
  const observer = new Client({ connectionString: disposable });
  afterAll(async () => { await observer.end().catch(() => {}); await collectionDb().$disconnect(); });

  it("independently observes a canceled slow statement end but quarantines the rejected read", async () => {
    await observer.connect();
    const marker = `jata_cancel_${randomUUID().replaceAll("-", "")}`;
    const db = collectionDb();
    const active = async () => (await observer.query<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND state='active' AND query LIKE $1",
      [`%${marker}%`],
    )).rows;
    const result = boundedCollectionRead(async mark => {
      mark();
      return db.$executeRawUnsafe(`SELECT pg_sleep(6) /* ${marker} */`);
    }).catch(error => error);
    expect(await until(async () => (await active()).length === 1, 5000)).toBe(true);
    const [{ pid }] = await active();
    // pg_cancel_backend returning true is dispatch, not a termination acknowledgment.
    const cancel = async () => observer.query<{ sent: boolean }>(
      "SELECT pg_cancel_backend(pid) AS sent FROM pg_stat_activity WHERE pid=$1 AND state='active' AND query LIKE $2",
      [pid, `%${marker}%`],
    );
    expect((await cancel()).rows[0]?.sent).toBe(true);
    await cancel(); // Duplicate request is conditional on this exact query still being active.
    expect(String(await result)).toMatch(/canceling statement due to user request/i);
    expect(await until(async () => (await active()).length === 0, 5000)).toBe(true);
    expect(collectionReadDiagnostics()).toMatchObject({ occupied: 1, quarantined: 1 });
    const seven = Array.from({ length: 7 }, () => boundedCollectionRead(async mark => {
      mark(); await db.$executeRaw`SELECT pg_sleep(0.3)`; return 1;
    }));
    await expect(boundedCollectionRead(async () => 1)).rejects.toBeInstanceOf(CollectionReadBusy);
    expect(await Promise.all(seven)).toHaveLength(7);
    expect(collectionReadDiagnostics()).toMatchObject({ occupied: 1, quarantined: 1 });
  }, 15000);
});
