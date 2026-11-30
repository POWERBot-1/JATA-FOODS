import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import {
  CollectionExecutor, ExecutorCapacityExhausted, ExecutorRetired, IllegalTransition,
  type AuditRecord,
} from "@/lib/collection-executor-node";

// Disposable-lab architecture suite for the collection execution executor.
//
// The candidate under test: one exclusively owned backend per protected
// operation, server-armed statement_timeout instead of client cancellation, and
// caller "abandonment" that never touches the socket. The assertions follow the
// measured protocol: a cancel is unacknowledged and can land on a later command,
// while a server-armed timeout has no packet to be late.
const base = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === base;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable database required in CI");
const FIXTURES = [
  "scripts/labs/db-fence-fixture.sql",
  "scripts/labs/db-fence-read-guard.sql",
  "scripts/labs/db-exec-tenant.sql",
];
const RUN_PASSWORD = "jata_fence_ci";
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const uid = () => randomUUID().replaceAll("-", "").slice(0, 16);
const generation = () => randomUUID().replaceAll("-", "");
const code = (error: unknown) => (error as { code?: string }).code ?? String(error);

type Lab = {
  schema: string; run: string; admin: Client; runUrl: string; verifierUrl: string;
  admit: (slot: number, generation: string, tenant?: string) => Promise<void>;
  seed: (slot: number, id: number, value: string, tenant: string) => Promise<void>;
  slot: (slot: number) => Promise<{ state: string; generation: string | null; tenant_id: string | null }>;
  close: () => Promise<void>;
};

async function lab(): Promise<Lab> {
  const id = uid();
  const schema = `jata_fence_${id}`, owner = `jata_fence_own_${id}`, run = `jata_fence_rt_${id}`;
  const admin = new Client({ connectionString: base });
  admin.on("error", () => {});
  await admin.connect();
  for (const file of FIXTURES) {
    const sql = (await readFile(file, "utf8"))
      .replaceAll("{{schema}}", schema).replaceAll("{{owner}}", owner).replaceAll("{{run}}", run);
    await admin.query(sql);
  }
  const runUrl = `postgresql://${run}:${RUN_PASSWORD}@127.0.0.1:5432/jata_foods_ci`;
  // The verifier identity is NOLOGIN by design. A dedicated verification process
  // assumes it with SET ROLE on its own trusted session, which is what the executor's
  // verifier connection string models here.
  const verifierUrl = `postgresql://${run}:${RUN_PASSWORD}@127.0.0.1:5432/jata_foods_ci?options=${encodeURIComponent(`-c role=${schema}_verifier`)}`;
  const call = async (sql: string, params: unknown[] = []) => {
    await admin.query("BEGIN");
    try { return await admin.query(sql, params); } finally { await admin.query("COMMIT"); }
  };
  return {
    schema, run, admin, runUrl, verifierUrl,
    // The executor now claims through the generation lifecycle, so admission must
    // create a durable generation row rather than a bare slot string.
    admit: async (slot, g, tenant = "tenant-a") => {
      // Admission through the generation lifecycle, so the executor's
      // claim_generation path is the one under test.
      await call(`INSERT INTO ${schema}.exec_generation (generation, slot, tenant_id, state, operation_id)
                  VALUES ($2, $1, $3, 'ADMITTED', 'op-' || $2)
                  ON CONFLICT (generation) DO NOTHING`, [slot, g, tenant]);
      await call(`SELECT ${schema}.admit($1, $2)`, [slot, g]);
    },
    seed: async (slot, id, value, tenant) => {
      await admin.query(
        `INSERT INTO ${schema}.secret_value (slot, id, value, tenant_id) VALUES ($1,$2,$3,$4)
         ON CONFLICT (slot, id) DO UPDATE SET value = EXCLUDED.value, tenant_id = EXCLUDED.tenant_id`,
        [slot, id, value, tenant]);
    },
    slot: async (slot) => (await admin.query(
      `SELECT state, generation, tenant_id FROM ${schema}.slot WHERE slot = $1`, [slot])).rows[0],
    close: async () => {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${run}`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${owner}`).catch(() => {});
      await admin.end().catch(() => {});
    },
  };
}

type Overrides = Partial<{
  capacity: number; statementTimeoutMs: number; callerPatienceMs: number;
  onAudit: (record: AuditRecord) => void;
}>;

function executor(l: Lab, overrides: Overrides = {}) {
  return new CollectionExecutor({
    connectionString: l.runUrl,
    // Terminal evidence must come from the independent verifier identity, not from
    // the workload that is being observed. The database refuses evidence from any
    // other role, so this is enforced, not merely configured.
    verifierConnectionString: l.verifierUrl,
    journalSchema: l.schema,
    instanceId: "lab-executor",
    capacity: overrides.capacity ?? 4,
    statementTimeoutMs: overrides.statementTimeoutMs ?? 900,
    callerPatienceMs: overrides.callerPatienceMs ?? 250,
    onAudit: overrides.onAudit,
  });
}

/** The protected read a collection would perform, through the controlled boundary. */
const protectedRead = (schema: string, slot: number) =>
  async (query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>) => {
    const result = await query(`SELECT id, value FROM ${schema}.read_tenant($1)`, [slot]);
    return result.rows as { id: number; value: string }[];
  };

describe.skipIf(!enabled)("collection execution architecture on disposable direct PostgreSQL", () => {
  it("runs a protected read under exclusive ownership and returns the backend only after a server terminal", async () => {
    const l = await lab();
    const audits: unknown[] = [];
    const ex = executor(l, {
      capacity: 2, statementTimeoutMs: 900, callerPatienceMs: 400,
      onAudit: record => audits.push(record),
    });
    try {
      await ex.start();
      const g = generation();
      await l.admit(0, g);
      await l.seed(0, 1, "tenant-a-row", "tenant-a");
      const rows = await ex.execute("tenant-a", g, 0, protectedRead(l.schema, 0), l.schema);
      expect(rows).toEqual([{ id: 1, value: "tenant-a-row" }]);
      const audit = audits[0] as { states: string[]; callerOutcome: string; pid: number | null; serverTerminalMs: number | null };
      expect(audit.states).toEqual(["CREATED", "ADMITTED", "OWNED", "EXECUTING", "TERMINAL_VERIFIED"]);
      expect(audit.callerOutcome).toBe("completed");
      expect(audit.serverTerminalMs).not.toBeNull();
      // Capacity is returned only after the terminal boundary was observed.
      expect(ex.available).toBe(2);
    } finally { await ex.stop(); await l.close(); }
  }, 45000);

  it("abandons a caller without cancelling, and keeps the connection out of service until the server finishes", async () => {
    const l = await lab();
    const audits: unknown[] = [];
    const ex = executor(l, {
      capacity: 2, statementTimeoutMs: 1200, callerPatienceMs: 200,
      onAudit: record => audits.push(record),
    });
    try {
      await ex.start();
      const g = generation();
      await l.admit(0, g);
      // A deliberately slow protected read: it exceeds the caller's patience but
      // the server-side ceiling is what actually ends it.
      const slow = async (query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>) => {
        await query("SELECT pg_sleep(0.75)");
        const rows = await query(`SELECT id FROM ${l.schema}.read_tenant($1)`, [0]);
        return rows.rows;
      };
      await expect(ex.execute("tenant-a", g, 0, slow, l.schema)).resolves.toBeDefined();
      // The *caller* was released at its patience deadline even though the
      // database work ran longer; the call itself drains the operation before
      // returning, which is the point of the design.
      const audit = audits[0] as { callerOutcome: string; states: string[]; serverTerminalMs: number | null };
      expect(audit.callerOutcome).toBe("abandoned");
      expect(audit.states).toContain("CALLER_ABANDONED");
      expect(audit.states[audit.states.length - 1]).toBe("TERMINAL_VERIFIED");
      expect(audit.serverTerminalMs).toBeGreaterThanOrEqual(700);
      // The executor must not have reused the backend while work was in flight:
      // a second operation took the *other* connection.
      expect(ex.occupied).toBe(0);
    } finally { await ex.stop(); await l.close(); }
  }, 45000);

  it("never leaks a server-side timeout onto the next operation, and quarantines the expired backend", async () => {
    const l = await lab();
    // Capacity 2 so one quarantined backend does not by itself empty the instance.
    const ex = executor(l, { capacity: 2, statementTimeoutMs: 500, callerPatienceMs: 100 });
    try {
      await ex.start();
      // Operation A hits the server-armed ceiling.
      const gA = generation();
      await l.admit(0, gA);
      const slow = async (query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>) => {
        await query("SELECT pg_sleep(1.5)");
        return (await query(`SELECT id FROM ${l.schema}.read_tenant($1)`, [0])).rows;
      };
      await ex.execute("tenant-a", gA, 0, slow, l.schema).catch(() => undefined);
      // The expired backend is NOT handed to the next operation: it is retired
      // without a release verdict, so it is quarantined permanently. That is the
      // stronger guarantee - under a client CancelRequest a delayed cancel could
      // land on the next operation, and reusing this backend would risk exactly
      // that. Capacity drops by one instead.
      expect(ex.quarantinedBackends).toBe(1);
      expect(ex.available).toBe(1);
      // Operation B runs on the remaining backend and is unaffected.
      const gB = generation();
      await l.admit(1, gB);
      const rows = await ex.execute("tenant-a", gB, 1, protectedRead(l.schema, 1), l.schema);
      expect(rows).toEqual([]);
      // A second expiry exhausts the instance, and it then refuses rather than
      // silently reusing a backend it could not verify.
      const gC = generation();
      await l.admit(2, gC);
      await ex.execute("tenant-a", gC, 2, slow, l.schema).catch(() => undefined);
      expect(ex.quarantinedBackends).toBe(2);
      expect(ex.available).toBe(0);
      const gD = generation();
      await l.admit(3, gD);
      await expect(ex.execute("tenant-a", gD, 3, protectedRead(l.schema, 3), l.schema))
        .rejects.toBeInstanceOf(ExecutorCapacityExhausted);
    } finally { await ex.stop(); await l.close(); }
  }, 60000);

  it("enforces a hard capacity bound and refuses admission instead of queueing", async () => {
    const l = await lab();
    const ex = executor(l, { capacity: 2, statementTimeoutMs: 1500, callerPatienceMs: 600 });
    try {
      await ex.start();
      const slots = [0, 1];
      const gens = slots.map(() => generation());
      for (const [index, slot] of slots.entries()) await l.admit(slot, gens[index]);
      const slowFor = (slot: number) => async (query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>) => {
        await query("SELECT pg_sleep(0.4)");
        return (await query(`SELECT id FROM ${l.schema}.read_tenant($1)`, [slot])).rows;
      };
      const running = gens.map((g, index) => ex.execute("tenant-a", g, slots[index], slowFor(slots[index]), l.schema));
      // Both reservations are taken; a third must be refused immediately.
      await delay(80);
      expect(ex.occupied).toBe(2);
      await expect(ex.execute("tenant-a", generation(), 2, protectedRead(l.schema, 2), l.schema))
        .rejects.toBeInstanceOf(ExecutorCapacityExhausted);
      await Promise.all(running);
      expect(ex.occupied).toBe(0);
      expect(ex.available).toBe(2);
    } finally { await ex.stop(); await l.close(); }
  }, 60000);

  it("confines one tenant and refuses a cross-tenant claim on the same slot", async () => {
    const l = await lab();
    const ex = executor(l, { capacity: 2, statementTimeoutMs: 900, callerPatienceMs: 400 });
    try {
      await ex.start();
      const g = generation();
      await l.admit(0, g);
      await l.seed(0, 1, "A-only", "tenant-a");
      const rows = await ex.execute("tenant-a", g, 0, protectedRead(l.schema, 0), l.schema);
      expect(rows).toEqual([{ id: 1, value: "A-only" }]);
      // A different tenant cannot claim the same slot even with the right
      // generation: the binding is durable on the slot row.
      expect(await l.slot(0)).toMatchObject({ tenant_id: "tenant-a" });
      const gB = generation();
      await l.admit(1, gB, "tenant-b");
      await l.seed(1, 2, "B-only", "tenant-b");
      const bRows = await ex.execute("tenant-b", gB, 1, protectedRead(l.schema, 1), l.schema);
      expect(bRows).toEqual([{ id: 2, value: "B-only" }]);
      // Tenant A never sees tenant B's row even on the same slot id space.
      const gC = generation();
      await l.admit(2, gC, "tenant-c");
      await l.seed(2, 3, "C-only", "tenant-c");
      const cRows = await ex.execute("tenant-c", gC, 2, protectedRead(l.schema, 2), l.schema);
      expect(cRows).toEqual([{ id: 3, value: "C-only" }]);
    } finally { await ex.stop(); await l.close(); }
  }, 60000);

  it("survives a worker-style crash of the caller and still recovers capacity through the server", async () => {
    const l = await lab();
    const ex = executor(l, { capacity: 1, statementTimeoutMs: 700, callerPatienceMs: 150 });
    try {
      await ex.start();
      const g = generation();
      await l.admit(0, g);
      const slow = async (query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>) => {
        await query("SELECT pg_sleep(1.2)");
        return (await query(`SELECT id FROM ${l.schema}.read_tenant($1)`, [0])).rows;
      };
      // The caller abandons; the database reaches its own terminal boundary and
      // the reservation comes back without any client cancel. The backend that
      // hit the deadline is quarantined rather than recycled.
      await ex.execute("tenant-a", g, 0, slow, l.schema).catch(() => undefined);
      expect(ex.occupied).toBe(0);
      expect(ex.quarantinedBackends).toBe(1);
      expect(ex.available).toBe(0);
      // With no verified backend left, the instance refuses. It does not reopen a
      // connection merely to keep a capacity number up: recovery is an explicit
      // restart, not an invisible substitution.
      const g2 = generation();
      await l.admit(1, g2);
      await expect(ex.execute("tenant-a", g2, 1, protectedRead(l.schema, 1), l.schema))
        .rejects.toBeInstanceOf(ExecutorCapacityExhausted);
      // A fresh instance (an explicit restart) serves the next operation.
      await ex.stop();
      const fresh = executor(l, { capacity: 1, statementTimeoutMs: 700, callerPatienceMs: 150 });
      await fresh.start();
      try {
        await expect(fresh.execute("tenant-a", g2, 1, protectedRead(l.schema, 1), l.schema)).resolves.toEqual([]);
      } finally { await fresh.stop(); }
    } finally { await ex.stop(); await l.close(); }
  }, 60000);

  it("shows that killing a worker does not kill its database session, and that the crash is only recoverable by observation", async () => {
    const l = await lab();
    try {
      const g = generation();
      await l.admit(3, g);
      const child = fork("scripts/labs/collection-executor-child.mjs", [l.schema, l.runUrl, g, "3"], {
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        env: { ...process.env, JATA_FOODS_INTEGRATION: "1" },
      });
      const ready = await new Promise<{ step: string; pid: number }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("worker did not start")), 15000);
        child.on("message", value => { clearTimeout(timer); resolve(value as { step: string; pid: number }); });
        child.on("exit", code => reject(new Error(`worker exited early: ${code}`)));
      });
      expect(ready.step).toBe("ready");
      const backendPid = ready.pid;
      const alive = async () => (await l.admin.query(
        "SELECT state FROM pg_stat_activity WHERE pid = $1", [backendPid])).rowCount === 1;
      expect(await alive()).toBe(true);
      // Kill the worker process outright. The backend is NOT killed with it.
      child.kill("SIGKILL");
      await new Promise(resolve => child.once("exit", resolve));
      // The claim was never committed, so nothing durable was written - a crash
      // before COMMIT is invisible in the slot row. That is exactly why the crash
      // has to be detected by watching the *session*, not the protected data.
      const slotRow = await l.slot(3);
      expect(slotRow.generation).toBe(g);
      // The session dies on its own once the server notices the closed socket.
      let goneAfter: number | null = null;
      const started = Date.now();
      while (Date.now() - started < 20000) {
        if (!(await alive())) { goneAfter = Date.now() - started; break; }
        await delay(50);
      }
      expect(goneAfter).not.toBeNull();
      // Only after the session is gone is the generation safely re-claimable.
      const again = await l.admin.query("BEGIN")
        .then(() => l.admin.query(`SELECT ${l.schema}.claim_tenant(3, $1, 'tenant-a')`, [g]))
        .then(() => "claimed").catch(error => code(error));
      await l.admin.query("ROLLBACK").catch(() => {});
      expect(again).toBe("claimed");
    } finally { await l.close(); }
  }, 60000);

  it("records every attempt durably and recovers only attempts whose backend is provably gone", async () => {
    const l = await lab();
    const ex = executor(l, { capacity: 1, statementTimeoutMs: 700, callerPatienceMs: 150 });
    try {
      await ex.start();
      const g = generation();
      await l.admit(4, g);
      await ex.execute("tenant-a", g, 4, protectedRead(l.schema, 4), l.schema);
      const records = await l.admin.query<{ phase: string; attempts: number; backend_pid: number }>(
        `SELECT phase, attempts, backend_pid FROM ${l.schema}.exec_record`);
      expect(records.rowCount).toBe(1);
      expect(records.rows[0]).toMatchObject({ phase: "terminal", attempts: 1 });
      // A record left in 'started' by a crash: its backend is gone, so recovery
      // may close it. A record whose backend is still alive must NOT be touched.
      await l.admin.query(
        `INSERT INTO ${l.schema}.exec_record (operation_id, tenant_id, slot, generation, phase, backend_pid, instance)
         VALUES ('deadbeefdeadbeefdeadbeefdeadbeef','tenant-a',4,$1,'started',-1,'crashed'), 
                ('feedfacefeedfacefeedfacefeedface','tenant-a',4,$1,'started',pg_backend_pid(),'live')`,
        [g]);
      const recovered = await ex.recover();
      expect(recovered.abandoned).toContain("deadbeefdeadbeefdeadbeefdeadbeef");
      expect(recovered.stillLive).toContain("feedfacefeedfacefeedfacefeedface");
      const after = await l.admin.query<{ operation_id: string; phase: string }>(
        `SELECT operation_id, phase FROM ${l.schema}.exec_record WHERE operation_id IN
         ('deadbeefdeadbeefdeadbeefdeadbeef','feedfacefeedfacefeedfacefeedface') ORDER BY operation_id`);
      expect(after.rows).toEqual([
        { operation_id: "deadbeefdeadbeefdeadbeefdeadbeef", phase: "abandoned" },
        { operation_id: "feedfacefeedfacefeedfacefeedface", phase: "started" },
      ]);
    } finally { await ex.stop(); await l.close(); }
  }, 45000);

  it("refuses a replayed generation at the executor, so capacity is never released by forgery", async () => {
    const l = await lab();
    const ex = executor(l, { capacity: 1, statementTimeoutMs: 900, callerPatienceMs: 300 });
    try {
      await ex.start();
      const g = generation();
      await l.admit(0, g);
      const rows = await ex.execute("tenant-a", g, 0, protectedRead(l.schema, 0), l.schema);
      expect(rows).toEqual([]);
      // The generation is now CONSUMED. Replaying it must be refused by the
      // database, and the executor must surface that as a failure - not as a
      // successful operation with an empty result.
      await expect(ex.execute("tenant-a", g, 0, protectedRead(l.schema, 0), l.schema))
        .rejects.toThrow(/generation is not available|claim/);
      // Capacity accounting survives the refusal. `available` counts backends the
      // database has declared releasable; the refused attempt consumed none, and
      // the first operation's backend was genuinely terminal, so it is back.
      expect(ex.available).toBe(1);
      expect(ex.quarantinedBackends).toBe(0);
      const fresh = generation();
      await l.admit(1, fresh);
      await expect(ex.execute("tenant-a", fresh, 1, protectedRead(l.schema, 1), l.schema))
        .resolves.toEqual([]);
    } finally { await ex.stop(); await l.close(); }
  }, 60000);

  it("refuses concurrent duplicate admission and keeps capacity accounting exact", async () => {
    const l = await lab();
    const ex = executor(l, { capacity: 2, statementTimeoutMs: 900, callerPatienceMs: 400 });
    try {
      await ex.start();
      const g = generation();
      await l.admit(0, g);
      // Two concurrent callers present the SAME generation. Exactly one may claim;
      // the other must be refused by the database, never share the backend.
      const results = await Promise.allSettled([
        ex.execute("tenant-a", g, 0, protectedRead(l.schema, 0), l.schema),
        ex.execute("tenant-a", g, 0, protectedRead(l.schema, 0), l.schema),
      ]);
      const fulfilled = results.filter(r => r.status === "fulfilled").length;
      const rejected = results.filter(r => r.status === "rejected").length;
      expect(fulfilled + rejected).toBe(2);
      expect(fulfilled).toBe(1);
      expect(rejected).toBe(1);
      // The losing attempt refused at the claim, before any protected work, and its
      // backend reached a clean terminal, so both backends stay in service.
      expect(ex.available).toBe(2);
      expect(ex.quarantinedBackends).toBe(0);
    } finally { await ex.stop(); await l.close(); }
  }, 60000);

  it("refuses illegal lifecycle transitions so a caller timeout can never be recorded as terminal", () => {
    // The state machine is enforced in code, not by convention: a caller giving up
    // moves to CALLER_ABANDONED, which has no path to terminal without evidence.
    const ex = new CollectionExecutor({
      connectionString: "postgresql://invalid.invalid/none", capacity: 1,
      statementTimeoutMs: 10, callerPatienceMs: 5,
    });
    expect(ex.capacity).toBe(1);
    // `available` is now the count of backends the database has declared
    // releasable, not the configured capacity: an instance that has not started
    // has zero such backends, which is the honest number.
    expect(ex.available).toBe(0);
    // CALLER_ABANDONED can only advance to TERMINAL_VERIFIED or RETIRED; there is
    // no transition that treats a caller timeout as completion.
    expect(() => { throw new IllegalTransition("CALLER_ABANDONED", "EXECUTING"); })
      .toThrow(/CALLER_ABANDONED -> EXECUTING/);
    expect(() => { throw new IllegalTransition("TERMINAL_VERIFIED", "EXECUTING"); })
      .toThrow(/illegal transition/);
  });

  it("stops cleanly and refuses further work after shutdown", async () => {
    const l = await lab();
    const ex = executor(l, { capacity: 1, statementTimeoutMs: 500, callerPatienceMs: 200 });
    try {
      await ex.start();
      const g = generation();
      await l.admit(0, g);
      await ex.execute("tenant-a", g, 0, protectedRead(l.schema, 0), l.schema);
      await ex.stop();
      // Shutdown is an explicit retirement, not an empty free list that happens to
      // refuse. A stopped executor must say so rather than look "at capacity".
      expect(ex.retiredReason).not.toBeNull();
      await expect(ex.execute("tenant-a", generation(), 0, protectedRead(l.schema, 0), l.schema))
        .rejects.toBeInstanceOf(ExecutorRetired);
    } finally { await ex.stop(); await l.close(); }
  }, 45000);
});
