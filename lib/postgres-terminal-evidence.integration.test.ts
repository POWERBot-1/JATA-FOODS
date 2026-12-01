import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

const url = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === url;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable database required in CI");
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn: () => Promise<boolean>) {
  const end = Date.now() + 5000;
  while (Date.now() < end) { if (await fn()) return true; await delay(20); }
  return fn();
}
async function clients() {
  const worker = new Client({ connectionString: url, statement_timeout: 6500 });
  const observer = new Client({ connectionString: url, query_timeout: 2500 });
  worker.on("error", () => {}); observer.on("error", () => {});
  await worker.connect(); await observer.connect();
  const pid = (await worker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  return { worker, observer, pid };
}

describe.skipIf(!enabled)("disposable PostgreSQL terminal evidence distinctions", () => {
  it("observes that canceled statement termination leaves an explicit transaction aborted until rollback", async () => {
    const { worker, observer, pid } = await clients();
    const marker = randomUUID().replaceAll("-", "");
    try {
      await worker.query("BEGIN");
      const txid = (await worker.query<{ id: string }>("SELECT txid_current()::text AS id")).rows[0].id;
      const sql = `SELECT pg_sleep(5) /* tx_cancel_${marker} */`;
      const pending = worker.query(sql).then(() => "success", error => error.code as string);
      expect(await until(async () => (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND state='active' AND query=$2 AND xact_start IS NOT NULL", [pid, sql])).rowCount === 1)).toBe(true);
      expect((await observer.query("SELECT pg_cancel_backend($1) AS accepted", [pid])).rows[0].accepted).toBe(true);
      expect(await pending).toBe("57014");
      // PostgreSQL 16 clears xact_start on abort even though the explicit
      // transaction block remains in failed state until ROLLBACK.
      expect(await until(async () => (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND state='idle in transaction (aborted)' AND xact_start IS NULL", [pid])).rowCount === 1)).toBe(true);
      await expect(worker.query("SELECT 1")).rejects.toMatchObject({ code: "25P02" });
      expect(txid).toMatch(/^\d+$/);
      await worker.query("ROLLBACK");
      expect(await until(async () => (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND state='idle' AND xact_start IS NULL AND query='ROLLBACK'", [pid])).rowCount === 1)).toBe(true);
      // Controlled observation only: no proof that arbitrary delayed cancels drained.
    } finally { await worker.end().catch(() => {}); await observer.end().catch(() => {}); }
  }, 12000);

  it("shows an observer transaction can retain a stale activity snapshot after the query ends", async () => {
    const { worker, observer, pid } = await clients();
    const marker = randomUUID().replaceAll("-", "");
    const sql = `SELECT pg_sleep(0.8) /* stat_snapshot_${marker} */`;
    try {
      const pending = worker.query(sql);
      expect(await until(async () => (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND state='active' AND query=$2", [pid, sql])).rowCount === 1)).toBe(true);
      await observer.query("BEGIN");
      expect((await observer.query("SELECT state FROM pg_stat_activity WHERE pid=$1", [pid])).rows[0].state).toBe("active");
      await pending;
      expect((await observer.query("SELECT state FROM pg_stat_activity WHERE pid=$1", [pid])).rows[0].state).toBe("active");
      await observer.query("SELECT pg_stat_clear_snapshot()");
      expect((await observer.query("SELECT state FROM pg_stat_activity WHERE pid=$1", [pid])).rows[0].state).toBe("idle");
      await observer.query("ROLLBACK");
    } finally { await worker.end().catch(() => {}); await observer.end().catch(() => {}); }
  }, 12000);
});
