import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { describe, expect, it } from "vitest";
import { acquireCollectionRead, collectionReadDiagnostics } from "./collection-read-limit";

const disposable = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === disposable;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable collection database required in CI");
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>, milliseconds = 5000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) { if (await check()) return true; await delay(25); }
  return check();
}

describe.skipIf(!enabled)("disposable direct PostgreSQL ownership races", () => {
  it("keeps a late cancel result and stale completion from releasing a reused connection's new read", async () => {
    const observer = new Client({ connectionString: disposable });
    const pool = new Pool({ connectionString: disposable, max: 1 });
    await observer.connect();
    const worker = await pool.connect();
    let released = false;
    try {
      const pid = (await worker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const oldMarker = `old_${randomUUID().replaceAll('-', '')}`;
      const nextMarker = `next_${randomUUID().replaceAll('-', '')}`;
      const active = async (marker: string) => (await observer.query(
        "SELECT pid FROM pg_stat_activity WHERE pid=$1 AND state='active' AND query LIKE $2", [pid, `%${marker}%`],
      )).rows.length === 1;
      const old = acquireCollectionRead()!;
      old.databaseStarted();
      const oldResult = worker.query(`SELECT pg_sleep(5) /* ${oldMarker} */`).catch(error => error);
      expect(await until(() => active(oldMarker))).toBe(true);
      // Keep this client checked out until the cancel completes: no newer
      // statement can use the backend while this test dispatches cancellation.
      const dispatch = await observer.query<{ sent: boolean }>('SELECT pg_cancel_backend($1) AS sent', [pid]);
      expect(dispatch.rows[0].sent).toBe(true); // dispatch is not termination
      expect(String(await oldResult)).toMatch(/canceling statement due to user request/i);
      expect(await until(async () => !(await active(oldMarker)))).toBe(true);
      old.finish(false); // production cannot certify all Prisma work from this observation
      worker.release(); released = true;
      const reused = await pool.connect();
      try {
        expect((await reused.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid).toBe(pid);
        const next = acquireCollectionRead()!;
        expect(next.operationId).not.toBe(old.operationId);
        next.databaseStarted();
        const nextResult = reused.query(`SELECT pg_sleep(0.6) /* ${nextMarker} */`);
        expect(await until(() => active(nextMarker))).toBe(true);
        // Simulate delivery of an old acknowledgement/completion only; never
        // send a stale cancellation to a reused backend.
        expect(dispatch.rows[0].sent).toBe(true);
        old.finish(true); old.timedOut(); old.databaseStarted();
        expect(collectionReadDiagnostics()).toMatchObject({ occupied: 2, quarantined: 1 });
        await nextResult;
        next.finish(true); next.finish(true);
        expect(collectionReadDiagnostics()).toMatchObject({ occupied: 1, quarantined: 1 });
      } finally { reused.release(); }
    } finally { if (!released) worker.release(true); await pool.end(); await observer.end(); }
  }, 15000);

  it("does not dispatch a stale cancel after a naturally completed statement and backend reuse", async () => {
    const observer = new Client({ connectionString: disposable });
    const pool = new Pool({ connectionString: disposable, max: 1 });
    await observer.connect();
    const worker = await pool.connect();
    try {
      const pid = (await worker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const oldMarker = `natural_${randomUUID().replaceAll('-', '')}`;
      const newMarker = `reused_${randomUUID().replaceAll('-', '')}`;
      await worker.query(`SELECT pg_sleep(0.1) /* ${oldMarker} */`);
      const next = worker.query(`SELECT pg_sleep(0.5) /* ${newMarker} */`);
      expect(await until(async () => (await observer.query(
        "SELECT pid FROM pg_stat_activity WHERE pid=$1 AND state='active' AND query LIKE $2", [pid, `%${newMarker}%`],
      )).rows.length === 1)).toBe(true);
      // Demonstrate that the old PID alone would now identify the wrong query.
      // No cancellation is sent, and a conditional observation is not a
      // general atomic cancel primitive in a pooled system.
      const stale = await observer.query("SELECT pid FROM pg_stat_activity WHERE pid=$1 AND state='active' AND query LIKE $2", [pid, `%${oldMarker}%`]);
      expect(stale.rows).toHaveLength(0);
      await next;
    } finally { worker.release(); await pool.end(); await observer.end(); }
  }, 10000);

  it("retains the slot when cancellation races backend termination and connection loss", async () => {
    const observer = new Client({ connectionString: disposable });
    const worker = new Client({ connectionString: disposable });
    worker.on('error', () => {});
    await observer.connect(); await worker.connect();
    try {
      const pid = (await worker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const marker = `term_${randomUUID().replaceAll('-', '')}`;
      const active = async () => (await observer.query(
        "SELECT pid FROM pg_stat_activity WHERE pid=$1 AND state='active' AND query LIKE $2", [pid, `%${marker}%`],
      )).rows.length === 1;
      const lease = acquireCollectionRead()!; lease.databaseStarted();
      const pending = worker.query(`SELECT pg_sleep(5) /* ${marker} */`).catch(error => error);
      expect(await until(active)).toBe(true);
      // This test exclusively owns the worker and issues no replacement query.
      // Both signals target that worker; neither boolean is termination proof.
      const signals = await observer.query<{ cancel_sent: boolean; terminate_sent: boolean }>(
        'SELECT pg_cancel_backend($1) AS cancel_sent, pg_terminate_backend($1) AS terminate_sent', [pid],
      );
      expect(signals.rows[0].cancel_sent).toBe(true);
      expect(signals.rows[0].terminate_sent).toBe(true);
      expect(await pending).toBeInstanceOf(Error);
      expect(await until(async () => (await observer.query('SELECT pid FROM pg_stat_activity WHERE pid=$1', [pid])).rows.length === 0)).toBe(true);
      lease.finish(false); lease.finish(true);
      expect(collectionReadDiagnostics().quarantined).toBe(2);
    } finally { await worker.end().catch(() => {}); await observer.end(); }
  }, 12000);
});
