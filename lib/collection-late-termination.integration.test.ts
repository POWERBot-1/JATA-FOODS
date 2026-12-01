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

  it("retains eight slots after caller timeout while PostgreSQL is active, then quarantines even after late success", async () => {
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
    expect(await until(async () => (await active()).length === 0 && collectionReadDiagnostics().quarantined === 8, 6000)).toBe(true);
    expect(collectionReadDiagnostics().occupied).toBe(8);
    await expect(boundedCollectionRead(async () => 1)).rejects.toBeInstanceOf(CollectionReadBusy);
  }, 25000);

});
