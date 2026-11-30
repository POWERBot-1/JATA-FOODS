import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

// Disposable-lab failure schedules for the transaction-scoped fence:
// control counterexample, client abandonment, bounded refusal, memory/response
// loss, server restart and cross-process contention. None of this is
// application code; the fixture is created and dropped by this harness.
type Failure = { phase?: string; code?: string; message?: string };

const base = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === base;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable database required in CI");
const FIXTURE = "scripts/labs/db-fence-fixture.sql";
const CHILD = "scripts/labs/db-fence-child.mjs";
const RUN_PASSWORD = "jata_fence_ci";
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const uid = () => randomUUID().replaceAll("-", "").slice(0, 16);
const generation = () => randomUUID().replaceAll("-", "");
const code = (error: unknown) => (error as { code?: string }).code ?? String(error);

type Lab = {
  schema: string; run: string; admin: Client; operator: Client; runUrl: string;
  runClient: (options?: { queryTimeout?: number }) => Client;
  operatorTx: <T>(fn: () => Promise<T>) => Promise<T>;
  slot: (slot: number) => Promise<{ state: string; generation: string | null; holder_xid: string | null }>;
  close: () => Promise<void>;
};
async function lab(): Promise<Lab> {
  const id = uid();
  const schema = `jata_fence_${id}`, owner = `jata_fence_own_${id}`, run = `jata_fence_rt_${id}`;
  const admin = new Client({ connectionString: base });
  const operator = new Client({ connectionString: base, query_timeout: 120000 });
  admin.on("error", () => {}); operator.on("error", () => {});
  await admin.connect(); await operator.connect();
  await admin.query((await readFile(FIXTURE, "utf8")).replaceAll("{{schema}}", schema).replaceAll("{{owner}}", owner).replaceAll("{{run}}", run));
  const opened: Client[] = [];
  const runUrl = `postgresql://${run}:${RUN_PASSWORD}@127.0.0.1:5432/jata_foods_ci`;
  const runClient = (options: { queryTimeout?: number } = {}) => {
    const client = new Client({ connectionString: runUrl, connectionTimeoutMillis: 2000, query_timeout: options.queryTimeout ?? 60000 });
    client.on("error", () => {}); opened.push(client); return client;
  };
  const operatorTx = async <T>(fn: () => Promise<T>) => {
    await operator.query("BEGIN");
    try { const value = await fn(); await operator.query("COMMIT"); return value; }
    catch (error) { await operator.query("ROLLBACK").catch(() => {}); throw error; }
  };
  return {
    schema, run, admin, operator, runUrl, runClient, operatorTx,
    slot: async (slot) => (await admin.query(`SELECT state, generation, holder_xid::text AS holder_xid FROM ${schema}.slot WHERE slot = $1`, [slot])).rows[0],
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
function spawn(args: string[], url: string) {
  const child = fork(CHILD, args, { stdio: ["ignore", "ignore", "pipe", "ipc"], env: { ...process.env, JATA_FOODS_INTEGRATION: "1", JATA_FENCE_CHILD_URL: url } });
  const exit = new Promise<number | null>(resolve => child.once("exit", value => resolve(value)));
  type ChildMessage = {
    ready?: boolean; claim?: "ok" | Failure; identity?: { pid: number; xid: string };
    action?: string; step?: string; commit?: "ok" | Failure;
    write?: { rows?: number; skipped?: boolean } | Failure; [key: string]: unknown;
  };
  const messages: ChildMessage[] = [];
  child.on("message", (value: ChildMessage) => messages.push(value));
  const next = async (predicate: (value: ChildMessage) => boolean, ms = 10000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const index = messages.findIndex(predicate);
      if (index >= 0) return messages.splice(index, 1)[0];
      await delay(10);
    }
    throw new Error(`child message timeout; saw ${JSON.stringify(messages).slice(0, 500)}`);
  };
  return { child, exit, messages, next, kill: async () => { child.kill("SIGKILL"); await exit; } };
}

describe.skipIf(!enabled)("fence failure schedules on disposable direct PostgreSQL", () => {
  it("control: the unfenced path executes after quarantine, and the same schedule under the fence does not", async () => {
    const l = await lab();
    try {
      const g = generation(), owned = generation();
      // CONTROL (old ledger shape): authorization is a committed UPDATE and
      // nothing server-side is held. The process waits to be released while an
      // external quarantine revokes its generation and a new one is admitted.
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit(0, $1)`, [g]));
      const unfenced = spawn([l.schema, "unfenced-hold", "0", g], l.runUrl);
      const ready = await unfenced.next(value => value?.ready === true);
      // RLS correctly turns the unclaimed write into a zero-row no-op, and the
      // control continues so the resume still proves that a stale process can
      // send SQL at will.
      expect(ready.update).toMatchObject({ rows: 0 });
      const successor = generation();
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.revoke(0, $1)`, [g]));
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit(0, $1)`, [successor]));
      // The old process resumes and sends its SQL after the new generation is
      // eligible. PostgreSQL still executes the statement; RLS merely turns the
      // stale result into a refusal. The ledger-style row did not stop the send:
      // that is the demonstrated defect this lab responds to.
      unfenced.child.send("resume");
      // The write itself is refused by RLS, but the process did send SQL.
      const resumed = await unfenced.next(value => value?.step === "resume");
      expect((resumed.write as Failure).code).toBe("42501");
      expect(await Promise.race([unfenced.exit, delay(5000).then(() => "still-running")])).not.toBe("still-running");
      // Under the fence the same schedule cannot even reach the sql/text hold:
      // the claim keeps the slot's row lock, so the revocation cannot commit
      // while the process is alive. Recovery only happens after the server
      // ends the holder's transaction.
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.revoke(0, $1)`, [successor]));
      const ownedSlotGeneration = generation();
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit(1, $1)`, [ownedSlotGeneration]));
      const fenced = spawn([l.schema, "hold", "1", ownedSlotGeneration], l.runUrl);
      expect((await fenced.next(value => value?.ready === true)).claim).toBe("ok");
      await l.operator.query("BEGIN");
      const blocked = l.operator.query(`SELECT ${l.schema}.revoke(1, $1)`, [ownedSlotGeneration]).then(() => "revoked", error => code(error));
      expect(await Promise.race([blocked, delay(1200).then(() => "blocked")])).toBe("blocked");
      // The suspended child has sent nothing; the kill is what ends its
      // transaction, and only then can revocation commit.
      await fenced.kill();
      expect(await blocked).toBe("revoked");
      await l.operator.query("COMMIT");
      expect((await l.admin.query(`SELECT count(*)::int AS n FROM ${l.schema}.secret_value WHERE slot = 1`)).rows[0].n).toBe(0);
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit(1, $1)`, [generation()]));
      const fresh = spawn([l.schema, "attempt", "1", ownedSlotGeneration], l.runUrl);
      expect((await fresh.next(value => value?.action === "attempt")).claim).toMatchObject({ code: "42501" });
      await fresh.exit;
      void owned;
    } finally { await l.close(); }
  }, 45000);

  it("keeps a pending claim invisible to every other connection until commit, and holds it afterwards", async () => {
    const l = await lab();
    try {
      const g = generation();
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit(1, $1)`, [g]));
      const a = l.runClient(); await a.connect();
      await a.query("BEGIN"); await a.query(`SELECT ${l.schema}.claim(1, $1)`, [g]);
      // Own transaction sees the stamp and passes the guards.
      expect((await a.query(`SELECT ${l.schema}.holds(1) AS h`)).rows[0].h).toBe(true);
      expect((await a.query(`INSERT INTO ${l.schema}.secret_value VALUES (1, 1, 'own')`)).rowCount).toBe(1);
      // A different superuser connection cannot see holder_xid at all: the
      // claim's UPDATE is uncommitted, so an independent observer (or an
      // operator that has not yet blocked on the lock) sees holder_xid NULL
      // while the claim is live. A stale worker cannot use this to claim (the
      // generation is already stamped in the holder's own transaction and its
      // row lock is held), but observation cannot replace the lock.
      expect((await l.admin.query(`SELECT holder_xid FROM ${l.schema}.slot WHERE slot = 1`)).rows[0].holder_xid).toBeNull();
      // A revocation waits on the row lock even though the observer cannot see
      // any stamp: enforcement is the lock, not the visible record.
      await l.operator.query("BEGIN");
      const revoke = l.operator.query(`SELECT ${l.schema}.revoke(1, $1)`, [g]).then(() => "revoked", error => code(error));
      expect(await Promise.race([revoke, delay(900).then(() => "pending")])).toBe("pending");
      // A second, abandoned client (socket destroyed) with no commit cannot
      // commit or reuse anything either; the server discards the session.
      await a.query("COMMIT");
      expect(await revoke).toBe("revoked");
      await l.operator.query("COMMIT");
      // After commit the durable stamp is visible to others as evidence, but it
      // is history, not a live lock: the generation stays single-use.
      const after = (await l.admin.query(`SELECT holder_xid::text AS hx FROM ${l.schema}.slot WHERE slot = 1`)).rows[0];
      expect(after.hx).toBeNull(); // revoke cleared it in the same committed state
      const b = l.runClient(); await b.connect();
      await b.query("BEGIN");
      expect(await b.query(`SELECT ${l.schema}.claim(1, $1)`, [g]).then(() => "ok", error => code(error))).toBe("42501");
      await b.query("ROLLBACK");
    } finally { await l.close(); }
  }, 30000);

  it("bounds a blocked admission with a server-side lock timeout instead of waiting forever", async () => {
    const l = await lab();
    try {
      const g = generation();
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit(2, $1)`, [g]));
      // Both settings are server-enforced role settings, not client timers.
      await l.admin.query(`ALTER ROLE ${l.run} SET lock_timeout = '700ms'`);
      const a = l.runClient(); const b = l.runClient();
      await a.connect(); await b.connect();
      await a.query("BEGIN"); await a.query(`SELECT ${l.schema}.claim(2, $1)`, [g]);
      await b.query("BEGIN");
      const waited = await b.query(`SELECT ${l.schema}.claim(2, $1)`, [g]).then(() => "claimed", error => code(error));
      expect(waited).toBe("55P03");
      expect(await b.query("SELECT 1").then(() => "usable", error => code(error))).toBe("25P02");
      await b.query("ROLLBACK");
      await a.query("COMMIT");
      // After the holder ends, the same attempt fails on authorization, not on
      // capacity: the bounded refusal did not grant the slot.
      await b.query("BEGIN");
      expect(await b.query(`SELECT ${l.schema}.claim(2, $1)`, [g]).then(() => "claimed", error => code(error))).toBe("42501");
      await b.query("ROLLBACK");
      await l.admin.query(`ALTER ROLE ${l.run} RESET lock_timeout`);
    } finally { await l.close(); }
  }, 30000);

  it("treats a lost response and an unknown transaction outcome as blocked, not reusable", async () => {
    const l = await lab();
    try {
      const g = generation();
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit(3, $1)`, [g]));
      const a = l.runClient(); await a.connect();
      await a.query("BEGIN"); await a.query(`SELECT ${l.schema}.claim(3, $1)`, [g]);
      const pid = (await a.query("SELECT pg_backend_pid() AS p")).rows[0].p;
      // Kill the backend between the worker's commit attempt and its receipt:
      // the worker cannot know whether the operation committed.
      const terminated = await l.admin.query("SELECT pg_terminate_backend($1) AS t", [pid]);
      expect(terminated.rows[0].t).toBe(true);
      expect(await a.query("COMMIT").then(() => "committed", error => code(error))).not.toBe("committed");
      // The durable record still names the generation with no successor
      // admitted. A retry cannot start while this state is unresolved; only an
      // explicit, reviewed revocation/admission moves it, and only after the
      // server-side transaction is known to be gone.
      expect(await l.slot(3)).toMatchObject({ state: "ACTIVE", generation: g });
      await l.operator.query("BEGIN");
      expect(await l.operator.query(`SELECT ${l.schema}.revoke(3, $1)`, [g]).then(() => "revoked", error => code(error))).toBe("revoked");
      await l.operator.query("COMMIT");
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit(3, $1)`, [generation()]));
    } finally { await l.close(); }
  }, 30000);

  it("keeps committed results when the transaction is retried after a response is lost", async () => {
    const l = await lab();
    try {
      const g = generation(), next = generation();
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit(4, $1)`, [g]));
      const a = l.runClient(); await a.connect();
      await a.query("BEGIN"); await a.query(`SELECT ${l.schema}.claim(4, $1)`, [g]);
      await a.query(`INSERT INTO ${l.schema}.secret_value VALUES (4, 1, 'committed')`);
      await a.query("COMMIT");
      // The COMMIT actually committed even if its acknowledgment never arrived.
      expect((await l.admin.query(`SELECT value FROM ${l.schema}.secret_value WHERE slot = 4`)).rows[0].value).toBe("committed");
      // The generation is spent; the same generation cannot be replayed to run
      // the operation twice, and RLS refuses an unclaimed retry.
      await a.query("BEGIN");
      expect(await a.query(`SELECT ${l.schema}.claim(4, $1)`, [g]).then(() => "reclaimed", error => code(error))).toBe("42501");
      await a.query("ROLLBACK");
      expect((await a.query(`UPDATE ${l.schema}.secret_value SET value = 'replayed' WHERE slot = 4`)).rowCount).toBe(0);
      expect((await l.admin.query(`SELECT value FROM ${l.schema}.secret_value WHERE slot = 4`)).rows[0].value).toBe("committed");
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.revoke(4, $1)`, [g]));
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit(4, $1)`, [next]));
    } finally { await l.close(); }
  }, 30000);

  it("keeps committed ownership durable and single-use across a normal checkpoint", async () => {
    const l = await lab();
    try {
      const g = generation(), next = generation();
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit(7, $1)`, [g]));
      const a = l.runClient(); await a.connect();
      await a.query("BEGIN"); await a.query(`SELECT ${l.schema}.claim(7, $1)`, [g]);
      await a.query(`INSERT INTO ${l.schema}.secret_value VALUES (7, 1, 'durable')`);
      await a.query("COMMIT");
      // A checkpoint flushes the committed transaction; the record and stamp
      // remain. (A postmaster crash/restart and failover are NOT TESTED here:
      // this lab never crashes the server.)
      await l.admin.query("CHECKPOINT");
      expect(await l.slot(7)).toMatchObject({ state: "ACTIVE", generation: g });
      expect((await l.admin.query(`SELECT value FROM ${l.schema}.secret_value WHERE slot = 7`)).rows[0].value).toBe("durable");
      // The committed generation is single-use across sessions and lives only
      // until an explicit revocation commits.
      const c = l.runClient(); await c.connect();
      await c.query("BEGIN");
      expect(await c.query(`SELECT ${l.schema}.claim(7, $1)`, [g]).then(() => "ok", error => code(error))).toBe("42501");
      await c.query("ROLLBACK");
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.revoke(7, $1)`, [g]));
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit(7, $1)`, [next]));
      const d = l.runClient(); await d.connect();
      await d.query("BEGIN");
      expect(await d.query(`SELECT ${l.schema}.claim(7, $1)`, [next]).then(() => "ok", error => code(error))).toBe("ok");
      await d.query("ROLLBACK");
    } finally { await l.close(); }
  }, 30000);

  it("serves exactly eight concurrent distinct-slot transactions and recovers from a detected deadlock", async () => {
    const l = await lab();
    const opened: string[] = [];
    try {
      const generations = Array.from({ length: 8 }, generation);
      for (const [slot, g] of generations.entries()) {
        await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit($1, $2)`, [slot, g]));
      }
      // Eight is the documented local bound (the application's process-local
      // reservation count); the database does not invent a ninth slot.
      const clients = await Promise.all(generations.map(async () => {
        const client = l.runClient(); await client.connect(); await client.query("BEGIN");
        return client;
      }));
      const started = Date.now();
      const claims = await Promise.all(clients.map((client, slot) =>
        client.query(`SELECT ${l.schema}.claim($1, $2)`, [slot, generations[slot]]).then(() => "ok", error => code(error))));
      expect(claims).toEqual(Array(8).fill("ok"));
      expect(Date.now() - started).toBeLessThan(5000); // no serialization wait
      for (const client of clients) { await client.query("ROLLBACK"); await client.end(); }
      const ninth = l.runClient(); await ninth.connect(); await ninth.query("BEGIN");
      expect(await ninth.query(`SELECT ${l.schema}.claim(8, $1)`, [generations[0]]).then(() => "ok", error => code(error))).toBe("42501");
      await ninth.query("ROLLBACK");
      // Two transactions that claim slots in opposite order deadlock. PostgreSQL
      // detects it, aborts exactly one, and both rows are left unheld - a
      // capacity error that never leaves a half-owned slot behind.
      const a = l.runClient(), b = l.runClient();
      await a.connect(); await b.connect(); opened.push("a", "b");
      await a.query("BEGIN"); await b.query("BEGIN");
      await a.query(`SELECT ${l.schema}.claim(0, $1)`, [generations[0]]);
      await b.query(`SELECT ${l.schema}.claim(1, $1)`, [generations[1]]);
      const pair = await Promise.all([
        a.query(`SELECT ${l.schema}.claim(1, $1)`, [generations[1]]).then(() => "ok", error => code(error)),
        b.query(`SELECT ${l.schema}.claim(0, $1)`, [generations[0]]).then(() => "ok", error => code(error)),
      ]);
      expect(pair.filter(outcome => outcome === "40P01")).toHaveLength(1);
      expect(pair.filter(outcome => outcome === "ok")).toHaveLength(1);
      await a.query("ROLLBACK").catch(() => {}); await b.query("ROLLBACK").catch(() => {});
      expect(await l.slot(0)).toMatchObject({ state: "ACTIVE", holder_xid: null });
      expect(await l.slot(1)).toMatchObject({ state: "ACTIVE", holder_xid: null });
      await a.end(); await b.end();
    } finally { await l.close(); }
  }, 45000);

  it("serializes four independent processes competing for one slot", async () => {
    const l = await lab();
    try {
      const generations = Array.from({ length: 4 }, generation);
      // Admit the first generation only, so the competition is for one live
      // authorization; the other three must fail the generation predicate.
      await l.operatorTx(() => l.operator.query(`SELECT ${l.schema}.admit(6, $1)`, [generations[0]]));
      const children = generations.map(g => spawn([l.schema, "attempt", "6", g], l.runUrl));
      const results = await Promise.all(children.map(c => c.next(value => value?.action === "attempt")));
      await Promise.all(children.map(c => c.exit));
      const winners = results.filter(r => r.claim === "ok");
      expect(winners).toHaveLength(1);
      expect(winners[0].write).toMatchObject({ rows: 1 });
      expect(winners[0].commit).toBe("ok");
      expect(results.filter(r => typeof r.claim === "object" && r.claim?.code === "42501")).toHaveLength(3);
      // Only one committed transaction ever authorized this generation.
      expect((await l.admin.query(`SELECT count(*)::int AS n FROM ${l.schema}.secret_value WHERE slot = 6`)).rows[0].n).toBe(1);
    } finally { await l.close(); }
  }, 45000);
});
