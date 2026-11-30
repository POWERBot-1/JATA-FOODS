import { randomUUID } from "node:crypto";
import { Client, Pool, type PoolClient } from "pg";
import { describe, expect, it } from "vitest";

// Isolated direct-PostgreSQL test of documented node-postgres APIs only.
// The URL gate is not proof that the local database is disposable.
const url = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === url;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable collection database required in CI");
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn: () => Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) { if (await fn()) return true; await delay(20); }
  return fn();
}

describe.skipIf(!enabled)("documented pg client ownership on disposable direct PostgreSQL", () => {
  it("holds a multi-statement transaction and its terminal barrier beyond driver completion until an independent observer checks it", async () => {
    const pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 300, statement_timeout: 6500 });
    const observer = new Client({ connectionString: url, connectionTimeoutMillis: 1500, query_timeout: 2500 });
    pool.on("error", () => {}); observer.on("error", () => {});
    let worker: PoolClient | undefined;
    try {
      await observer.connect(); worker = await pool.connect();
      const generation = randomUUID().replaceAll("-", "");
      const label = `jata_public_${generation}`;
      await worker.query("SELECT set_config('application_name', $1, false)", [label]);
      const identity = (await worker.query<{ pid: number; backend_start: string; server_start: string; database_name: string }>(
        "SELECT pg_backend_pid() AS pid, backend_start::text, pg_postmaster_start_time()::text AS server_start, current_database() AS database_name FROM pg_stat_activity WHERE pid=pg_backend_pid()",
      )).rows[0];
      expect(identity).toBeTruthy();
      const observe = async (query: string, state: string) => (await observer.query(
        "SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND backend_start::text=$2 AND pg_postmaster_start_time()::text=$3 AND datname=$4 AND application_name=$5 AND state=$6 AND query=$7",
        [identity.pid, identity.backend_start, identity.server_start, identity.database_name, label, state, query],
      )).rowCount === 1;
      const slow = `SELECT pg_sleep(0.8) /* public_${generation} */`;
      const barrier = `SELECT 1 /* public_barrier_${generation} */`;
      await worker.query("BEGIN");
      expect((await worker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid).toBe(identity.pid);
      const running = worker.query(slow);
      expect(await until(() => observe(slow, "active"))).toBe(true);
      await expect(pool.connect()).rejects.toThrow(); // no automatic checkout after saturation
      await running;
      expect((await worker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid).toBe(identity.pid);
      await worker.query("COMMIT");
      await worker.query(barrier);
      expect(pool.idleCount).toBe(0); // held despite successful query and commit
      expect(await until(() => observe(barrier, "idle"))).toBe(true);
      worker.release(); worker = undefined;
      expect(pool.idleCount).toBe(1);
      worker = await pool.connect();
      expect((await worker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid).toBe(identity.pid);
      worker.release(); worker = undefined;
    } finally {
      // Test cleanup only, not a terminal or production recovery claim.
      if (worker) worker.release(true);
      await pool.end(); await observer.end().catch(() => {});
    }
  }, 12000);
});
