import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { collectionDb } from "./collection-db-node";
import { boundedCollectionRead, CollectionReadBusy, CollectionReadTimeout } from "./collection-read-boundary";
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

  it("retains eight slots after caller timeout while PostgreSQL is active, then recovers after acknowledged success", async () => {
    await observer.connect();
    const marker = `jata_wait_${randomUUID().replaceAll("-", "")}`;
    const db = collectionDb();
    const active = async () => (await observer.query<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND state='active' AND query LIKE $1",
      [`%${marker}%`],
    )).rows;
    // Each SQL statement is individually below the 6.5s statement timeout,
    // but the whole operation outlasts the nine-second caller wait.
    const outcomes = Array.from({ length: 8 }, () => boundedCollectionRead(async mark => {
      mark();
      await db.$executeRawUnsafe(`SELECT pg_sleep(5.2) /* ${marker}_first */`);
      await db.$executeRawUnsafe(`SELECT pg_sleep(5.2) /* ${marker}_second */`);
      return 1;
    }).catch(error => error));
    expect(await until(async () => (await active()).length === 8, 5000)).toBe(true);
    await expect(boundedCollectionRead(async () => 1)).rejects.toBeInstanceOf(CollectionReadBusy);
    expect((await Promise.all(outcomes)).every(value => value instanceof CollectionReadTimeout)).toBe(true);
    expect((await active()).length).toBe(8);
    expect(collectionReadDiagnostics()).toMatchObject({ occupied: 8, timedOut: 8, quarantined: 0 });
    await expect(boundedCollectionRead(async () => 1)).rejects.toBeInstanceOf(CollectionReadBusy);
    expect(await until(async () => (await active()).length === 0 && collectionReadDiagnostics().occupied === 0, 6000)).toBe(true);
    const recovered = await Promise.all(Array.from({ length: 8 }, () => boundedCollectionRead(async mark => {
      mark(); return db.$queryRaw<Array<{ value: number }>>`SELECT 1::int AS value`;
    })));
    expect(recovered.every(result => result[0]?.value === 1)).toBe(true);
    const repeated = Array.from({ length: 8 }, () => boundedCollectionRead(async mark => {
      mark(); await db.$executeRaw`SELECT pg_sleep(0.5)`; return 1;
    }));
    await expect(boundedCollectionRead(async () => 1)).rejects.toBeInstanceOf(CollectionReadBusy);
    expect(await Promise.all(repeated)).toHaveLength(8);
    expect(collectionReadDiagnostics().occupied).toBe(0);
  }, 25000);

  it("independently observes a canceled slow statement end but quarantines the rejected read", async () => {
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
