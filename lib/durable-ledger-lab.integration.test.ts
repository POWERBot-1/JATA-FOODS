import { randomUUID } from "node:crypto";
import { execFile, fork } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

// Disposable-only test harness. The SQL table is deliberately not a migration,
// and the privileged fixture is not a production trust or security boundary.
const url = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === url;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable database required in CI");
const run = promisify(execFile);
const uid = () => randomUUID().replaceAll("-", "");
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn: () => Promise<boolean>) {
  const end = Date.now() + 5000;
  while (Date.now() < end) { if (await fn()) return true; await delay(20); }
  return fn();
}
async function child(schema: string, action: string, slot: number, generation: string) {
  const { stdout } = await run(process.execPath, ["scripts/labs/durable-ledger-child.mjs", schema, action, String(slot), generation], { timeout: 8000, maxBuffer: 4096 });
  return JSON.parse(stdout) as { changed: boolean };
}
async function fixture(fn: (db: Client, schema: string) => Promise<void>) {
  const schema = `jata_ledger_${uid()}`;
  const db = new Client({ connectionString: url, connectionTimeoutMillis: 1500, query_timeout: 3000 });
  await db.connect();
  try {
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.query(`CREATE TABLE "${schema}".reservation (slot integer PRIMARY KEY CHECK (slot BETWEEN 0 AND 7), generation text, state text NOT NULL CHECK (state IN ('FREE','ACTIVE','QUARANTINED','CONFIRMED')), deadline timestamptz, evidence jsonb)`);
    await db.query(`INSERT INTO "${schema}".reservation(slot,state) SELECT n,'FREE' FROM generate_series(0,7) n`);
    await fn(db, schema);
  } finally { await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await db.end(); }
}

describe.skipIf(!enabled)("durable reservation experiment on disposable direct PostgreSQL", () => {
  it("atomically caps competing processes and retains eight quarantines across expiry and new processes", async () => {
    await fixture(async (db, schema) => {
      const generations = Array.from({ length: 4 }, uid);
      const results = await Promise.all(generations.map(g => child(schema, "claim", 0, g)));
      expect(results.filter(x => x.changed)).toHaveLength(1);
      const winner = generations[results.findIndex(x => x.changed)];
      expect((await db.query(`SELECT deadline < clock_timestamp() AS expired FROM "${schema}".reservation WHERE slot=0`)).rows[0].expired).toBe(true);
      expect((await child(schema, "claim", 0, uid())).changed).toBe(false); // separate restarted process, expired lease
      expect((await child(schema, "quarantine", 0, winner)).changed).toBe(true);
      expect((await child(schema, "release-confirmed", 0, winner)).changed).toBe(false);
      expect((await child(schema, "quarantine", 0, uid())).changed).toBe(false);
      for (let i = 1; i < 8; i++) {
        const g = uid(); expect((await child(schema, "claim", i, g)).changed).toBe(true);
        expect((await child(schema, "quarantine", i, g)).changed).toBe(true);
      }
      const rows = await db.query(`SELECT state,count(*)::int AS n FROM "${schema}".reservation GROUP BY state`);
      expect(rows.rows).toEqual([{ state: "QUARANTINED", n: 8 }]);
      expect((await child(schema, "claim", 7, uid())).changed).toBe(false);
    });
  }, 25000);

  it("fences an old release after conditional natural completion and a new generation", async () => {
    await fixture(async (db, schema) => {
      const old = uid(), next = uid();
      expect((await child(schema, "claim", 0, old)).changed).toBe(true);
      const worker = new Client({ connectionString: url, statement_timeout: 6500 });
      const observer = new Client({ connectionString: url, query_timeout: 2500 });
      await worker.connect(); await observer.connect();
      try {
        const label = `jata_ledger_${old}`;
        await worker.query("SELECT set_config('application_name',$1,false)", [label]);
        const identity = (await worker.query<{ pid: number; backend_start: string; server_start: string }>("SELECT pg_backend_pid() AS pid, backend_start::text, pg_postmaster_start_time()::text AS server_start FROM pg_stat_activity WHERE pid=pg_backend_pid()" )).rows[0];
        await worker.query("BEGIN");
        const txid = (await worker.query<{ id: string }>("SELECT txid_current()::text AS id")).rows[0].id;
        await worker.query("SELECT 1"); await worker.query("COMMIT");
        const barrier = `SELECT 1 /* ledger_barrier_${old} */`;
        await worker.query(barrier);
        const seen = await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND backend_start::text=$2 AND pg_postmaster_start_time()::text=$3 AND datname=current_database() AND application_name=$4 AND state='idle' AND xact_start IS NULL AND query=$5", [identity.pid, identity.backend_start, identity.server_start, label, barrier]);
        expect(seen.rowCount).toBe(1);
        // Trusted harness records a conditional, test-only proof. A production
        // verifier/authenticated ledger and absence of external cancels are NOT proven.
        expect((await db.query(`UPDATE "${schema}".reservation SET state='CONFIRMED',evidence=$3 WHERE slot=$1 AND generation=$2 AND state='ACTIVE'`, [0, old, JSON.stringify({ generation: old, identity, txid, barrier, terminal: "test-only-matching-idle-barrier", cancellation: "none-by-fixture", externalCancel: "assumed-absent-not-proven" })])).rowCount).toBe(1);
        expect((await child(schema, "release-confirmed", 0, old)).changed).toBe(true);
        expect((await child(schema, "claim", 0, next)).changed).toBe(true);
        const running = worker.query(`SELECT pg_sleep(1) /* next_${next} */`);
        expect(await until(async () => (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND state='active' AND query=$2", [identity.pid, `SELECT pg_sleep(1) /* next_${next} */`])).rowCount === 1)).toBe(true);
        expect((await child(schema, "release-confirmed", 0, old)).changed).toBe(false);
        expect((await db.query(`SELECT state,generation FROM "${schema}".reservation WHERE slot=0`)).rows[0]).toEqual({ state: "ACTIVE", generation: next });
        await running;
        expect((await child(schema, "quarantine", 0, next)).changed).toBe(true);
        await observer.end();
        await expect(observer.query("SELECT 1")).rejects.toThrow();
        expect((await child(schema, "release-confirmed", 0, next)).changed).toBe(false);
      } finally { await worker.end().catch(() => {}); await observer.end().catch(() => {}); }
    });
  }, 15000);

  it("retains a completed operation when its independent verifier connection is terminated", async () => {
    await fixture(async (db, schema) => {
      const generation = uid();
      expect((await child(schema, "claim", 0, generation)).changed).toBe(true);
      const worker = new Client({ connectionString: url, statement_timeout: 6500 });
      const observer = new Client({ connectionString: url, query_timeout: 2500 });
      worker.on("error", () => {}); observer.on("error", () => {});
      await worker.connect(); await observer.connect();
      try {
        const observerPid = (await observer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        await worker.query(`SELECT 1 /* observer_loss_${generation} */`);
        const disconnected = new Promise<boolean>(resolve => observer.once("end", () => resolve(true)));
        expect((await db.query("SELECT pg_terminate_backend($1) AS terminated", [observerPid])).rows[0].terminated).toBe(true);
        expect(await Promise.race([disconnected, delay(3000).then(() => false)])).toBe(true);
        await expect(observer.query("SELECT 1")).rejects.toThrow();
        expect((await child(schema, "release-confirmed", 0, generation)).changed).toBe(false);
        expect((await child(schema, "quarantine", 0, generation)).changed).toBe(true);
        expect((await child(schema, "claim", 0, uid())).changed).toBe(false);
      } finally { await worker.end().catch(() => {}); await observer.end().catch(() => {}); }
    });
  }, 12000);

  it("demonstrates that a quarantined paused process can still send SQL, and process death does not release its slot", async () => {
    await fixture(async (db, schema) => {
      const generation = uid();
      const worker = fork("scripts/labs/durable-ledger-child.mjs", [schema, "stale-send", "0", generation], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
      let exited = false; worker.once("exit", () => { exited = true; });
      const exit = new Promise<void>(resolve => worker.once("exit", () => resolve()));
      try {
        const info = await new Promise<{ changed: boolean; pid: number }>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("child IPC timeout")), 5000);
          worker.once("message", value => { clearTimeout(timer); resolve(value as { changed: boolean; pid: number }); });
          worker.once("error", error => { clearTimeout(timer); reject(error); });
          worker.once("exit", () => { clearTimeout(timer); reject(new Error("child exited before claim")); });
        });
        expect(info.changed).toBe(true);
        expect((await child(schema, "quarantine", 0, generation)).changed).toBe(true);
        worker.send("resume");
        expect(await until(async () => (await db.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND state='active' AND query=$2", [info.pid, `SELECT pg_sleep(2) /* stale_${generation} */`])).rowCount === 1)).toBe(true);
        // This is a real stale-process SQL send: the durable row did not fence it.
        worker.kill("SIGKILL"); await exit;
        expect((await child(schema, "claim", 0, uid())).changed).toBe(false);
        expect((await child(schema, "release-confirmed", 0, generation)).changed).toBe(false);
        expect((await db.query(`SELECT state,generation FROM "${schema}".reservation WHERE slot=0`)).rows[0]).toEqual({ state: "QUARANTINED", generation });
      } finally { if (!exited) { worker.kill("SIGKILL"); await exit; } }
    });
  }, 15000);
});
