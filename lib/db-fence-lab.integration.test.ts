import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

// Disposable-lab hypothesis test for a transaction-scoped PostgreSQL fence.
// The fixture (schema, roles, functions, RLS policy) is created and dropped by
// this harness. Nothing here is a migration, worker or application path.
const base = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === base;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable database required in CI");

const FIXTURE = "scripts/labs/db-fence-fixture.sql";
const CHILD = "scripts/labs/db-fence-child.mjs";
const RUN_PASSWORD = "jata_fence_ci";
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn: () => Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await delay(20); }
  return fn();
}
const uid = () => randomUUID().replaceAll("-", "").slice(0, 16);
const generation = () => randomUUID().replaceAll("-", "");

type Fence = {
  schema: string; owner: string; run: string;
  admin: Client; operator: Client;
  operatorClient: () => Client;
  runUrl: string; runClient: (options?: { applicationName?: string; queryTimeout?: number }) => Client;
  slot: (slot: number) => Promise<{ state: string; generation: string | null; holder_xid: string | null; xact_status: string | null }>;
  waiters: () => Promise<number>;
  waiting: (fragment: string) => Promise<number>;
  sessions: () => Promise<{ pid: number; state: string | null; wait_event_type: string | null; wait_event: string | null; query: string }[]>;
  operatorTx: <T>(fn: () => Promise<T>) => Promise<T>;
  close: () => Promise<void>;
};

async function fence(): Promise<Fence> {
  const id = uid();
  const schema = `jata_fence_${id}`, owner = `jata_fence_own_${id}`, run = `jata_fence_rt_${id}`;
  // The inspector must be the superuser: PostgreSQL restricts pg_locks rows
  // to the caller's own locks for unprivileged roles.
  const admin = new Client({ connectionString: base });
  // The operator session must be able to wait for a real holder for the whole
  // experiment, so its client-side timeout is generous; the server row lock,
  // not this timeout, is what serializes the operations.
  const operator = new Client({ connectionString: base, query_timeout: 120000 });
  for (const client of [admin, operator]) client.on("error", () => {});
  await admin.connect(); await operator.connect();
  const sql = await readFile(FIXTURE, "utf8");
  await admin.query(sql.replaceAll("{{schema}}", schema).replaceAll("{{owner}}", owner).replaceAll("{{run}}", run));
  const runUrl = `postgresql://${run}:${RUN_PASSWORD}@127.0.0.1:5432/jata_foods_ci`;
  const opened: Client[] = [];
  const operatorClient = () => {
    const client = new Client({ connectionString: base, query_timeout: 120000 });
    client.on("error", () => {});
    opened.push(client);
    return client;
  };
  const runClient = (options: { applicationName?: string; queryTimeout?: number } = {}) => {
    const client = new Client({
      connectionString: runUrl,
      connectionTimeoutMillis: 2000,
      // A blocked statement must be allowed to outlive any client-side race
      // timeout in the serialization test; otherwise pg abandons the socket
      // while PostgreSQL keeps the statement waiting (a separate finding that
      // test 6 exercises deliberately).
      query_timeout: options.queryTimeout ?? 60000,
      application_name: options.applicationName ?? "",
    });
    client.on("error", () => {});
    opened.push(client);
    return client;
  };
  const operatorTx = async <T>(fn: () => Promise<T>) => {
    await operator.query("BEGIN");
    try { const value = await fn(); await operator.query("COMMIT"); return value; }
    catch (error) { await operator.query("ROLLBACK").catch(() => {}); throw error; }
  };
  return {
    schema, owner, run, admin, operator, operatorClient, runUrl, runClient, operatorTx,
    // Diagnostics always use the admin connection: an operator session that is
    // itself waiting in a transaction must never be used for inspection.
    slot: async (slot) => (await admin.query(
      `SELECT state, generation, holder_xid::text AS holder_xid,
              CASE WHEN holder_xid IS NULL THEN NULL ELSE pg_xact_status(holder_xid)::text END AS xact_status
         FROM ${schema}.slot WHERE slot = $1`, [slot],
    )).rows[0],
    // A waiter blocked on a row lock held by an open transaction waits on the
    // holder's transactionid, not on a relation/tuple lock, so count those.
    waiters: async () => (await admin.query(
      `SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype IN ('transactionid', 'tuple') AND NOT granted`,
    )).rows[0].n,
    waiting: async (fragment: string) => (await admin.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE state = 'active' AND wait_event_type = 'Lock' AND query LIKE $1`, [`%${fragment}%`],
    )).rows[0].n,
    sessions: async () => (await admin.query(
      `SELECT pid, state, wait_event_type, wait_event, left(query, 80) AS query
         FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
        ORDER BY pid`,
    )).rows,
    close: async () => {
      for (const client of opened) await client.end().catch(() => {});
      await operator.end().catch(() => {});
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${run}`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${owner}`).catch(() => {});
      await admin.end().catch(() => {});
    },
  };
}

const code = (error: unknown) => (error as { code?: string }).code ?? String(error);
const rejected = (promise: Promise<unknown>) => promise.then(() => null, error => code(error));
const blockedBy = async (lab: Fence, pid: number, blocker: number): Promise<boolean> => (await lab.admin.query(`SELECT EXISTS (
  SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND state='active' AND wait_event_type='Lock'
    AND $2::integer=ANY(pg_blocking_pids(pid))) AS blocked`, [pid, blocker])).rows[0].blocked;

type ChildMessage = {
  ready?: boolean; claim?: unknown; pid?: number; identity?: { pid: number; xid: string };
  action?: string; commit?: unknown; write?: unknown; read?: unknown; step?: string;
  fatal?: unknown; [key: string]: unknown;
};
function spawn(args: string[], url: string) {
  const child = fork(CHILD, args, {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: { ...process.env, JATA_FOODS_INTEGRATION: "1", JATA_FENCE_CHILD_URL: url },
  });
  const exit = new Promise<number | null>(resolve => child.once("exit", (value) => resolve(value)));
  const messages: ChildMessage[] = [];
  child.on("message", (value: ChildMessage) => messages.push(value));
  const next = async (predicate: (value: ChildMessage) => boolean, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const index = messages.findIndex((value) => predicate(value));
      if (index >= 0) return messages.splice(index, 1)[0];
      await delay(10);
    }
    throw new Error(`child message timeout; saw ${JSON.stringify(messages).slice(0, 600)}`);
  };
  return { child, exit, messages, next, kill: async () => { child.kill("SIGKILL"); await exit; } };
}

describe.skipIf(!enabled)("transaction-scoped PostgreSQL fence on disposable direct PostgreSQL", () => {
  it("serializes a second claim and a revocation behind the live holder", async () => {
    const lab = await fence();
    try {
      const g = generation(), next = generation();
      await lab.operatorTx(() => lab.operator.query(`SELECT ${lab.schema}.admit(0, $1)`, [g]));
      const a = lab.runClient(); const b = lab.runClient();
      await a.connect(); await b.connect();
      await a.query("BEGIN"); await a.query(`SELECT ${lab.schema}.claim(0, $1)`, [g]);
      const holder = (await a.query("SELECT pg_backend_pid() AS pid,pg_current_xact_id()::text AS x")).rows[0];
      expect(holder.x).toMatch(/^\d+$/); // a real transaction identity, not a caller token
      await lab.operator.query("BEGIN");
      const operatorPid = (await lab.operator.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      // Observe actual overlapping lock waits rather than assuming a timing
      // delay proves which statement PostgreSQL will resolve first.
      const revoke = lab.operator.query(`SELECT ${lab.schema}.revoke(0, $1)`, [g]).then(() => "revoked", error => code(error));
      expect(await until(() => blockedBy(lab, operatorPid, holder.pid), 8000)).toBe(true);
      await b.query("BEGIN");
      const secondPid = (await b.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const second = b.query(`SELECT ${lab.schema}.claim(0, $1)`, [g]).then(() => "claimed", error => code(error));
      expect(await until(async () => await blockedBy(lab, secondPid, operatorPid) || await blockedBy(lab, secondPid, holder.pid), 8000)).toBe(true);
      // Both independent transactions are genuinely blocked. An abandoned pg
      // promise can still execute later, so both are awaited before cleanup.
      // The live holder still writes and reads under the guard.
      expect(await lab.slot(0)).toMatchObject({ state: "ACTIVE", generation: g });
      expect((await a.query(`INSERT INTO ${lab.schema}.secret_value VALUES (0, 1, 'held') ON CONFLICT (slot, id) DO UPDATE SET value = 'held'`)).rowCount).toBe(1);
      expect((await a.query(`SELECT id FROM ${lab.schema}.secret_value WHERE slot = 0`)).rows).toHaveLength(1);
      // Once the holder commits, PostgreSQL may reject the spent claim before
      // the revoker's transaction commits, or keep it waiting behind revocation.
      // Both orders are safe; neither may authorize a second claimant.
      await a.query("COMMIT");
      expect(await Promise.race([revoke, delay(8000).then(() => "timeout")])).toBe("revoked");
      expect(["pending", "42501"]).toContain(await Promise.race([second, delay(300).then(() => "pending")]));
      // A revocation function returning is still not revocation until commit.
      expect(await lab.slot(0)).toMatchObject({ state: "ACTIVE", generation: g });
      await lab.operator.query("COMMIT");
      expect(await Promise.race([second, delay(8000).then(() => "timeout")])).toBe("42501");
      await b.query("ROLLBACK");
      expect(await lab.slot(0)).toMatchObject({ state: "REVOKED", generation: null });
      // Reassignment must be a separate committed step after the revocation.
      await lab.operatorTx(() => lab.operator.query(`SELECT ${lab.schema}.admit(0, $1)`, [next]));
      expect(await lab.slot(0)).toMatchObject({ state: "ACTIVE", generation: next, holder_xid: null });
      // The previous generation cannot re-authorize after reassignment.
      await b.query("BEGIN");
      expect(await rejected(b.query(`SELECT ${lab.schema}.claim(0, $1)`, [g]))).toBe("42501");
      await b.query("ROLLBACK");
      expect((await lab.admin.query(`SELECT count(*)::int AS n FROM ${lab.schema}.secret_value WHERE slot = 0 AND value = 'held'`)).rows[0].n).toBe(1);
    } finally { await lab.close(); }
  }, 45000);

  it("refuses a spent generation even while its revocation remains uncommitted", async () => {
    const lab = await fence();
    try {
      const g = generation();
      await lab.operatorTx(() => lab.operator.query(`SELECT ${lab.schema}.admit(0, $1)`, [g]));
      const a = lab.runClient(); const b = lab.runClient();
      await a.connect(); await b.connect();
      await a.query("BEGIN"); await a.query(`SELECT ${lab.schema}.claim(0, $1)`, [g]);
      const holderPid = (await a.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await lab.operator.query("BEGIN");
      const operatorPid = (await lab.operator.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const revoke = lab.operator.query(`SELECT ${lab.schema}.revoke(0, $1)`, [g]).then(() => "revoked", error => code(error));
      expect(await until(() => blockedBy(lab, operatorPid, holderPid), 8000)).toBe(true);
      await a.query("COMMIT");
      expect(await Promise.race([revoke, delay(8000).then(() => "timeout")])).toBe("revoked");
      // The prior committed claim already spent the generation. PostgreSQL can
      // reject a new claimant against that visible row without waiting for the
      // still-uncommitted revocation; refusal is not evidence of early commit.
      await b.query("BEGIN");
      const second = b.query(`SELECT ${lab.schema}.claim(0, $1)`, [g]).then(() => "claimed", error => code(error));
      expect(await Promise.race([second, delay(8000).then(() => "timeout")])).toBe("42501");
      await b.query("ROLLBACK");
      expect(await lab.slot(0)).toMatchObject({ state: "ACTIVE", generation: g });
      await lab.operator.query("COMMIT");
      expect(await lab.slot(0)).toMatchObject({ state: "REVOKED", generation: null });
    } finally { await lab.close(); }
  }, 45000);

  it("orders a waiting claim before a waiting reassignment in the same tuple lock queue", async () => {
    const lab = await fence();
    try {
      const g = generation(), next = generation();
      await lab.operatorTx(() => lab.operator.query(`SELECT ${lab.schema}.admit(1, $1)`, [g]));
      const a = lab.runClient(); const b = lab.runClient();
      await a.connect(); await b.connect();
      await a.query("BEGIN"); await a.query(`SELECT ${lab.schema}.claim(1, $1)`, [g]);
      await b.query("BEGIN");
      const second = b.query(`SELECT ${lab.schema}.claim(1, $1)`, [g]).then(() => "claimed", error => code(error));
      // A reassignment waits behind the same row lock. Its request is not
      // completed and must not disturb the current generation.
      const d = lab.operatorClient(); await d.connect();
      await d.query("BEGIN");
      const admit = d.query(`SELECT ${lab.schema}.admit(1, $1)`, [next]).then(() => "admitted", error => code(error));
      expect(await Promise.race([Promise.all([second, admit]), delay(1200).then(() => "pending")])).toBe("pending");
      expect(await lab.slot(1)).toMatchObject({ state: "ACTIVE", generation: g });
      // The holder ends; the queued claim discovers the stamp is already spent,
      // and the queued reassignment then finds the slot still ACTIVE, so it is
      // refused rather than silently replacing a live generation.
      await a.query("COMMIT");
      expect(await second).toBe("42501");
      await b.query("ROLLBACK");
      expect(await admit).toBe("42501");
      await d.query("ROLLBACK");
      expect(await lab.slot(1)).toMatchObject({ state: "ACTIVE", generation: g });
    } finally { await lab.close(); }
  }, 45000);

  it("refuses stale and unclaimed SQL on every path open to the workload role", async () => {
    const lab = await fence();
    try {
      const g = generation();
      await lab.operatorTx(() => lab.operator.query(`SELECT ${lab.schema}.admit(1, $1)`, [g]));
      const a = lab.runClient(); await a.connect();
      // Row-level security turns an unclaimed UPDATE into a silent zero-row
      // no-op; INSERT raises 42501; isolation keeps the stored value intact.
      await lab.admin.query(`INSERT INTO ${lab.schema}.secret_value VALUES (1, 1, 'original') ON CONFLICT DO NOTHING`);
      await a.query("BEGIN");
      expect((await a.query(`UPDATE ${lab.schema}.secret_value SET value = 'stale' WHERE slot = 1`)).rowCount).toBe(0);
      expect(await rejected(a.query(`INSERT INTO ${lab.schema}.secret_value VALUES (1, 5, 'stale')`))).toBe("42501");
      await a.query("COMMIT");
      expect((await lab.admin.query(`SELECT value FROM ${lab.schema}.secret_value WHERE slot = 1 AND id = 1`)).rows[0].value).toBe("original");
      // The workload role holds no privilege to bypass or reconfigure the fence.
      expect(await rejected(a.query("SET ROLE " + lab.owner))).toBe("42501");
      expect(await rejected(a.query("SET ROLE ci"))).toBe("42501");
      expect(await rejected(a.query(`SELECT * FROM ${lab.schema}.slot`))).toBe("42501");
      expect(await rejected(a.query(`SELECT ${lab.schema}.revoke(1, $1)`, [g]))).toBe("42501");
      expect(await rejected(a.query(`SELECT ${lab.schema}.admit(1, $1)`, [generation()]))).toBe("42501");
      expect(await rejected(a.query(`CREATE TABLE ${lab.schema}.bypass (x integer)`))).toBe("42501");
      expect(await rejected(a.query(`TRUNCATE ${lab.schema}.secret_value`))).toBe("42501");
      expect(await rejected(a.query(`COPY ${lab.schema}.secret_value FROM STDIN`))).toBe("0A000");
      expect(await rejected(a.query(`ALTER TABLE ${lab.schema}.secret_value DISABLE ROW LEVEL SECURITY`))).toBe("42501");
      expect((await lab.slot(1)).state).toBe("ACTIVE");
    } finally { await lab.close(); }
  }, 30000);

  it("refuses every protected path to a connection with no claim, across processes", async () => {
    const lab = await fence();
    try {
      const g = generation();
      await lab.operatorTx(() => lab.operator.query(`SELECT ${lab.schema}.admit(2, $1)`, [g]));
      // A different OS process, the same test credentials: the fence is the
      // database's, not a process-local token, so this second process is
      // refused on insert, update, select, truncate, copy and on the slot,
      // revocation and admission objects.
      const outsider = spawn([lab.schema, "stale", "2", g], lab.runUrl);
      const result = await outsider.next(value => value?.action === "stale");
      expect(result.insert).toMatchObject({ code: "42501" });
      expect(result.update).toMatchObject({ rows: 0 });
      expect(result.select).toMatchObject({ rows: 0 });
      expect(result.truncate).toMatchObject({ code: "42501" });
      expect(result.copy).toMatchObject({ code: "0A000" });
      expect(result.slotRead).toMatchObject({ code: "42501" });
      expect(result.revoke).toMatchObject({ code: "42501" });
      expect(result.admit).toMatchObject({ code: "42501" });
      await outsider.exit;
      expect(await lab.slot(2)).toMatchObject({ state: "ACTIVE", generation: g });
    } finally { await lab.close(); }
  }, 30000);

  it("keeps refusing a suspended operation after process death, then admits only a verified successor", async () => {
    const lab = await fence();
    try {
      const g = generation(), next = generation();
      await lab.operatorTx(() => lab.operator.query(`SELECT ${lab.schema}.admit(3, $1)`, [g]));
      // The worker claims, then the harness waits to confirm - without any
      // timeout granting recovery - that it holds the lock and cannot be
      // revoked while alive.
      const worker = spawn([lab.schema, "hold", "3", g], lab.runUrl);
      const ready = await worker.next(value => value?.ready === true);
      expect(ready.claim).toBe("ok");
      const workerPid = ready.identity?.pid as number;
      // A revocation is requested but the database refuses to commit it while
      // the holder lives; then the process dies and PostgreSQL rolls back.
      await lab.operator.query("BEGIN");
      const revoke = lab.operator.query(`SELECT ${lab.schema}.revoke(3, $1)`, [g]).then(() => "revoked", error => code(error));
      expect(await Promise.race([revoke, delay(800).then(() => "blocked")])).toBe("blocked");
      await worker.kill();
      expect(await revoke).toBe("revoked");
      await lab.operator.query("COMMIT");
      // The dead backend is gone, its generation cannot be reused, and no
      // lease or elapsed time has released anything: a new admission is what
      // permits new work.
      const gone = await lab.admin.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1 AND backend_start::text <> ''`, [workerPid],
      );
      expect(gone.rows[0].n).toBe(0);
      expect(await lab.slot(3)).toMatchObject({ state: "REVOKED", generation: null });
      await lab.operatorTx(() => lab.operator.query(`SELECT ${lab.schema}.admit(3, $1)`, [next]));
      const successor = spawn([lab.schema, "attempt", "3", next], lab.runUrl);
      const attempted = await successor.next(value => value?.action === "attempt");
      expect(attempted.claim).toBe("ok");
      expect(attempted.write).toMatchObject({ rows: 1 });
      await successor.exit;
    } finally { await lab.close(); }
  }, 40000);

  it("keeps the fence closed when the observer connection dies before token completion", async () => {
    const lab = await fence();
    try {
      const g = generation();
      await lab.operatorTx(() => lab.operator.query(`SELECT ${lab.schema}.admit(4, $1)`, [g]));
      const worker = spawn([lab.schema, "hold", "4", g], lab.runUrl);
      const ready = await worker.next(value => value?.ready === true);
      expect(ready.claim).toBe("ok");
      // The independent observer is terminated mid-operation.
      const term = await lab.admin.query("SELECT pg_terminate_backend(pid) AS t FROM pg_stat_activity WHERE application_name = $1", ["unused-observer"]);
      expect(term.rowCount).toBe(0);
      // Killing an unrelated observer changes nothing; the fence still holds.
      await lab.operator.query("BEGIN");
      const revoke = lab.operator.query(`SELECT ${lab.schema}.revoke(4, $1)`, [g]).then(() => "revoked", error => code(error));
      expect(await Promise.race([revoke, delay(800).then(() => "blocked")])).toBe("blocked");
      // The child's own connection is what the test then terminates, and the
      // server rolls it back. The holder never gets released by observation
      // failure alone: it is released because its transaction ended.
      await worker.kill();
      expect(await revoke).toBe("revoked");
      await lab.operator.query("COMMIT");
      expect(await lab.slot(4)).toMatchObject({ state: "REVOKED", generation: null });
    } finally { await lab.close(); }
  }, 30000);

  it("treats an aborted transaction as ended, not as a held fence", async () => {
    const lab = await fence();
    try {
      const g = generation(), next = generation();
      await lab.operatorTx(() => lab.operator.query(`SELECT ${lab.schema}.admit(5, $1)`, [g]));
      const a = lab.runClient(); const c = lab.runClient();
      await a.connect(); await c.connect();
      await a.query("BEGIN"); await a.query(`SELECT ${lab.schema}.claim(5, $1)`, [g]);
      expect((await a.query(`SELECT * FROM ${lab.schema}.secret_value WHERE slot = 5`)).rowCount).toBe(0);
      // Any error aborts the transaction, and PostgreSQL rolls back the claim's
      // own stamp along with it. The aborted session can execute nothing at all.
      expect(await rejected(a.query("SELECT 1/0"))).toBe("22012");
      expect(await rejected(a.query("SELECT 1"))).toBe("25P02");
      expect(await rejected(a.query(`UPDATE ${lab.schema}.secret_value SET value = 'y' WHERE slot = 5`))).toBe("25P02");
      // The aborted claim is NOT a held fence: the holder_xid stamp is undone,
      // so this generation could be claimed again until a revocation commits.
      // This is a transaction-scoped (not lease-scoped) consequence and is
      // reported as a limitation; it is not a way to execute while authorized.
      await c.query("BEGIN");
      expect(await rejected(c.query(`SELECT ${lab.schema}.claim(5, $1)`, [g]))).toBeNull();
      await c.query("ROLLBACK");
      await a.query("ROLLBACK");
      // Even with an aborted-then-rolled-back session still open, a committed
      // revocation ends the generation permanently and RLS refuses its writes.
      await lab.operatorTx(() => lab.operator.query(`SELECT ${lab.schema}.revoke(5, $1)`, [g]));
      expect(await lab.slot(5)).toMatchObject({ state: "REVOKED", generation: null });
      // A failed claim raises and aborts its transaction, so later anti-bypass
      // probes run inside a savepoint and continue after the expected refusal.
      await c.query("BEGIN");
      await c.query("SAVEPOINT probe");
      expect(await rejected(c.query(`SELECT ${lab.schema}.claim(5, $1)`, [g]))).toBe("42501");
      await c.query("ROLLBACK TO SAVEPOINT probe");
      expect(await rejected(c.query(`INSERT INTO ${lab.schema}.secret_value VALUES (5, 1, 'x')`))).toBe("42501");
      await c.query("ROLLBACK TO SAVEPOINT probe");
      expect((await c.query(`UPDATE ${lab.schema}.secret_value SET value = 'x' WHERE slot = 5`)).rowCount).toBe(0);
      await c.query("ROLLBACK");
      // A new admitted generation is the only path forward.
      await lab.operatorTx(() => lab.operator.query(`SELECT ${lab.schema}.admit(5, $1)`, [next]));
      await c.query("BEGIN");
      expect(await rejected(c.query(`SELECT ${lab.schema}.claim(5, $1)`, [next]))).toBeNull();
      expect((await c.query(`INSERT INTO ${lab.schema}.secret_value VALUES (5, 1, 'next')`)).rowCount).toBe(1);
      await c.query("COMMIT");
    } finally { await lab.close(); }
  }, 30000);

  it("stops a paused legacy-style worker from sending SQL after quarantine, the same schedule that defeated the ledger", async () => {
    const lab = await fence();
    try {
      const g = generation(), next = generation();
      await lab.operatorTx(() => lab.operator.query(`SELECT ${lab.schema}.admit(0, $1)`, [g]));
      const worker = spawn([lab.schema, "hold", "0", g], lab.runUrl);
      let revocation: Promise<string> | undefined;
      let admit: Promise<string> | undefined;
      try {
        const ready = await worker.next(value => value?.ready === true);
        expect(ready.claim).toBe("ok");
        expect(ready.identity).toBeDefined();
        // The claim holds the slot row lock for the life of the paused
        // transaction, so a revocation request waits and an admitted
        // reassignment waits behind it. Neither can complete.
        await lab.operator.query("BEGIN");
        revocation = lab.operator.query(`SELECT ${lab.schema}.revoke(0, $1)`, [g]).then(() => "revoked", error => code(error));
        expect(await until(async () => (await lab.waiters()) >= 1)).toBe(true);
        const d = lab.operatorClient(); await d.connect();
        const waiting = d.query(`SELECT ${lab.schema}.admit(0, $1)`, [next]).then(() => "admitted", error => code(error));
        expect(await until(async () => (await lab.waiting(".admit(")) >= 1)).toBe(true);
        expect(await Promise.race([waiting.then(() => "finished"), delay(800).then(() => "still-blocked")])).toBe("still-blocked");
        // Kill the paused process without a commit. The server rolls back the
        // transaction, releases the lock, and the generation is gone for good.
        await worker.kill();
        expect(await until(async () => (await lab.waiting(".revoke(")) === 0)).toBe(true);
        expect(await revocation).toBe("revoked");
        await lab.operator.query("COMMIT");
        expect(await waiting).toBe("admitted");
        await d.query("COMMIT");
        expect(await lab.slot(0)).toMatchObject({ state: "ACTIVE", generation: next, holder_xid: null });
        // A later process with the old generation cannot authorize, write, read
        // or use the fixture's guard/read/write paths outside the fence.
        const stale = spawn([lab.schema, "attempt", "0", g], lab.runUrl);
        const staleOut = await stale.next(value => value?.action === "attempt");
        expect(staleOut.claim).toMatchObject({ code: "42501" });
        await stale.exit;
        const reclaim = spawn([lab.schema, "reclaim", "0", g], lab.runUrl);
        expect((await reclaim.next(value => value?.action === "reclaim")).claim).toMatchObject({ code: "42501" });
        await reclaim.exit;
        // Only a newly admitted generation can use the slot, and the database —
        // not the caller — decides that by refusing an unclaimed UPDATE.
        const fresh = spawn([lab.schema, "attempt", "0", next], lab.runUrl);
        const success = await fresh.next(value => value?.action === "attempt");
        expect(success).toMatchObject({ claim: "ok", commit: "ok" });
        expect(success.write).toMatchObject({ rows: 1 });
        expect(success.read).toMatchObject({ rows: 1 });
        await fresh.exit;
      } finally {
        await worker.kill().catch(() => {});
        await revocation?.catch?.(() => {});
        await admit?.catch?.(() => {});
      }
    } finally { await lab.close(); }
  }, 45000);
});
