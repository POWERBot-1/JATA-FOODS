import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

// Disposable-lab read/write authorization hardening on top of the proven
// transaction-scoped fence. The question is narrow: can every protected read
// fail explicitly instead of silently returning an authorization-filtered empty
// result, without weakening the existing write fence?
//
// Mechanism under test (scripts/labs/db-fence-read-guard.sql): no direct table
// privileges for the workload role at all; only SECURITY DEFINER entry points
// that RAISE (SQLSTATE 42501) before touching the protected table.
const base = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === base;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable database required in CI");
const FIXTURE = "scripts/labs/db-fence-fixture.sql";
const HARDENING = "scripts/labs/db-fence-read-guard.sql";
const CHILD = "scripts/labs/db-fence-child.mjs";
const RUN_PASSWORD = "jata_fence_ci";
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const uid = () => randomUUID().replaceAll("-", "").slice(0, 16);
const generation = () => randomUUID().replaceAll("-", "");
const code = (error: unknown) => (error as { code?: string }).code ?? String(error);

const unauthorized = { ok: false as const, code: "42501" as const };

type Lab = {
  schema: string; run: string; admin: Client; operator: Client; inspector: Client; runUrl: string;
  runClient: (options?: { queryTimeout?: number }) => Client;
  operatorTx: <T>(fn: () => Promise<T>) => Promise<T>;
  admit: (slot: number, generation: string) => Promise<void>;
  revoke: (slot: number, generation: string) => Promise<void>;
  seed: (slot: number, id: number, value: string) => Promise<void>;
  read: (client: Client, slot: number) => Promise<{ ok: true; rows: number } | { ok: false; code: string }>;
  write: (client: Client, slot: number, id: number, value: string) => Promise<{ ok: true; rows: number } | { ok: false; code: string }>;
  slot: (slot: number) => Promise<{ state: string; generation: string | null }>;
  close: () => Promise<void>;
};

async function lab(): Promise<Lab> {
  const id = uid();
  const schema = `jata_fence_${id}`, owner = `jata_fence_own_${id}`, run = `jata_fence_rt_${id}`;
  const render = (sql: string) =>
    sql.replaceAll("{{schema}}", schema).replaceAll("{{owner}}", owner).replaceAll("{{run}}", run);
  const admin = new Client({ connectionString: base });
  const operator = new Client({ connectionString: base, query_timeout: 120000 });
  // A separate inspector: the admin client is often inside a long revocation
  // transaction and must never be used for diagnostics.
  const inspector = new Client({ connectionString: base });
  for (const client of [admin, operator, inspector]) client.on("error", () => {});
  await Promise.all([admin.connect(), operator.connect(), inspector.connect()]);
  await admin.query(render(await readFile(FIXTURE, "utf8")));
  await admin.query(render(await readFile(HARDENING, "utf8")));
  const runUrl = `postgresql://${run}:${RUN_PASSWORD}@127.0.0.1:5432/jata_foods_ci`;
  const opened: Client[] = [];
  const runClient = (options: { queryTimeout?: number } = {}) => {
    const client = new Client({ connectionString: runUrl, connectionTimeoutMillis: 2000, query_timeout: options.queryTimeout ?? 60000 });
    client.on("error", () => {}); opened.push(client); return client;
  };
  const operatorTx = async <T>(fn: () => Promise<T>) => {
    await operator.query("BEGIN");
    try { const value = await fn(); await operator.query("COMMIT"); return value; }
    catch (error) { await operator.query("ROLLBACK").catch(() => {}); throw error; }
  };
  const call = async (fn: string) => operatorTx(() => operator.query(fn));
  return {
    schema, run, admin, operator, inspector, runUrl, runClient, operatorTx,
    admit: (slot, g) => call(`SELECT ${schema}.admit(${slot}, '${g}')`).then(() => undefined),
    revoke: (slot, g) => call(`SELECT ${schema}.revoke(${slot}, '${g}')`).then(() => undefined),
    // Seeding uses the fixture admin because a workload claim would spend the
    // generation (holder_xid persists after commit - proven single-use).
    seed: async (slot, rowId, value) => {
      await admin.query(
        `INSERT INTO ${schema}.secret_value (slot, id, value) VALUES ($1, $2, $3)
         ON CONFLICT (slot, id) DO UPDATE SET value = EXCLUDED.value`, [slot, rowId, value]);
    },
    read: async (client, slot) => client.query(`SELECT id, value FROM ${schema}.read_secret($1)`, [slot])
      .then(result => ({ ok: true as const, rows: result.rowCount ?? 0 }), error => ({ ok: false as const, code: code(error) })),
    write: async (client, slot, rowId, value) => client.query(`SELECT ${schema}.write_secret($1, $2, $3)`, [slot, rowId, value])
      .then(result => ({ ok: true as const, rows: result.rowCount ?? 0 }), error => ({ ok: false as const, code: code(error) })),
    slot: async (slot) => (await inspector.query(`SELECT state, generation FROM ${schema}.slot WHERE slot = $1`, [slot])).rows[0],
    close: async () => {
      for (const client of opened) await client.end().catch(() => {});
      await operator.end().catch(() => {}); await inspector.end().catch(() => {});
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${run}`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${owner}`).catch(() => {});
      await admin.end().catch(() => {});
    },
  };
}

describe.skipIf(!enabled)("database-enforced read/write authorization on disposable direct PostgreSQL", () => {
  it("fails explicitly on every unauthorized read route that used to return zero rows", async () => {
    const l = await lab();
    try {
      const g = generation();
      await l.admit(0, g);
      await l.seed(0, 1, "protected");
      const client = l.runClient(); await client.connect();
      // The control finding: under the base fixture alone this exact statement
      // returned 0 rows and SQLSTATE 00000. The hardened surface must instead
      // refuse it at the privilege layer.
      const direct = await client.query(`SELECT id FROM ${l.schema}.secret_value WHERE slot = 0`)
        .then(() => null, error => error as { code: string });
      expect(direct?.code).toBe("42501");
      const privileges = await client.query(
        `SELECT has_table_privilege(current_user, $1, 'SELECT') AS table_select,
                has_function_privilege(current_user, $2, 'EXECUTE') AS legacy_reader`,
        [`${l.schema}.secret_value`, `${l.schema}.guard_read(integer)`]);
      expect(privileges.rows[0]).toMatchObject({ table_select: false, legacy_reader: false });
      // Every controlled route raises 42501 rather than returning rows: 0.
      expect(await l.read(client, 0)).toMatchObject(unauthorized);
      expect(await l.write(client, 0, 2, "x")).toMatchObject(unauthorized);
      const view = await client.query(`SELECT * FROM ${l.schema}.v_read_secret`).then(() => null, error => error as { code: string });
      expect(view?.code).toBe("42501");
      const assertHold = await client.query(`SELECT ${l.schema}.assert_holds(0)`).then(() => null, error => error as { code: string });
      expect(assertHold?.code).toBe("42501");
      // A read of a *different* slot under a valid claim is also explicit, not empty.
      await client.query("BEGIN");
      expect(await client.query(`SELECT ${l.schema}.claim(0, $1)`, [g]).then(() => "ok")).toBe("ok");
      expect(await l.read(client, 1)).toMatchObject({ code: "42501" });
      await client.query("COMMIT");
    } finally { await l.close(); }
  }, 45000);

  it("serves reads and writes only inside the claimed transaction, including through the view", async () => {
    const l = await lab();
    try {
      const g = generation();
      await l.admit(0, g);
      const client = l.runClient(); await client.connect();
      await client.query("BEGIN");
      await client.query(`SELECT ${l.schema}.claim(0, $1)`, [g]);
      // An empty table is still an explicit success for an authorized reader:
      // the authorization assertion runs before the row scan.
      expect(await l.read(client, 0)).toMatchObject({ ok: true, rows: 0 });
      expect(await l.write(client, 0, 7, "inside")).toMatchObject({ ok: true });
      const read = await client.query(`SELECT id, value FROM ${l.schema}.read_secret(0)`);
      expect(read.rows).toEqual([{ id: 7, value: "inside" }]);
      const view = await client.query(`SELECT id, value FROM ${l.schema}.v_read_secret`);
      expect(view.rows).toEqual([{ id: 7, value: "inside" }]);
      await client.query("COMMIT");
      // After commit the same backend is no longer authorized: explicit error.
      expect(await l.read(client, 0)).toMatchObject(unauthorized);
      expect(await client.query(`SELECT * FROM ${l.schema}.v_read_secret`).then(() => null, error => (error as { code: string }).code)).toBe("42501");
    } finally { await l.close(); }
  }, 45000);

  it("stops a stale generation from reading after a committed revocation and reassignment", async () => {
    const l = await lab();
    try {
      const g = generation(), next = generation();
      await l.admit(0, g);
      await l.seed(0, 1, "gen-one");
      const stale = l.runClient(); await stale.connect();
      await stale.query("BEGIN"); await stale.query(`SELECT ${l.schema}.claim(0, $1)`, [g]);
      expect(await l.read(stale, 0)).toMatchObject({ ok: true, rows: 1 });
      await stale.query("COMMIT");
      await l.revoke(0, g);
      await l.admit(0, next);
      // The old generation can neither claim nor read; both are explicit errors,
      // never an empty result the caller could mistake for "no data".
      await stale.query("BEGIN");
      expect(await stale.query(`SELECT ${l.schema}.claim(0, $1)`, [g]).then(() => "ok", error => code(error))).toBe("42501");
      await stale.query("ROLLBACK");
      expect(await l.read(stale, 0)).toMatchObject(unauthorized);
      expect(await l.write(stale, 0, 5, "stale")).toMatchObject(unauthorized);
      // The successor generation works on the same slot.
      const fresh = l.runClient(); await fresh.connect();
      await fresh.query("BEGIN"); await fresh.query(`SELECT ${l.schema}.claim(0, $1)`, [next]);
      expect(await l.read(fresh, 0)).toMatchObject({ ok: true, rows: 1 });
      await fresh.query("COMMIT");
    } finally { await l.close(); }
  }, 45000);

  it("refuses reads from a second transaction, a second connection, and a new process with the same credentials", async () => {
    const l = await lab();
    try {
      const g = generation();
      await l.admit(2, g);
      await l.seed(2, 1, "owned");
      const holder = l.runClient(); await holder.connect();
      await holder.query("BEGIN"); await holder.query(`SELECT ${l.schema}.claim(2, $1)`, [g]);
      expect(await l.read(holder, 2)).toMatchObject({ ok: true, rows: 1 });
      // Same generation, different transaction on the same connection cannot
      // start while the first holds the row lock; a different connection cannot
      // claim either. Both must be explicit failures.
      const second = l.runClient(); await second.connect();
      await second.query("BEGIN");
      // A claim from another transaction blocks on the holder's row lock, so the
      // contention is bounded server-side rather than with a client-side race
      // (an abandoned pg promise would still execute later).
      await second.query("SET LOCAL lock_timeout = '700ms'");
      const blocked = await second.query(`SELECT ${l.schema}.claim(2, $1)`, [g]).then(() => "ok", error => code(error));
      expect(blocked).toBe("55P03");
      await second.query("ROLLBACK");
      expect(await l.read(second, 2)).toMatchObject(unauthorized);
      await holder.query("COMMIT");
      // A brand-new OS process with the same workload credentials: every route fails.
      const child = fork(CHILD, [l.schema, "read", "2", g], {
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        env: { ...process.env, JATA_FOODS_INTEGRATION: "1", JATA_FENCE_CHILD_URL: l.runUrl },
      });
      const message = await new Promise<{ results: { label: string; outcome: { rows?: number; code?: string } }[]; identity: { pid: number } }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("child timed out")), 15000);
        child.on("message", value => { clearTimeout(timer); resolve(value as never); });
        child.on("exit", exitCode => reject(new Error(`child exited early: ${exitCode}`)));
      });
      const byLabel = Object.fromEntries(message.results.map(entry => [entry.label, entry.outcome]));
      for (const label of ["direct-select", "controlled-read", "view-read", "legacy-guard-read", "controlled-write"]) {
        expect(byLabel[label], `${label} must be refused`).toMatchObject({ code: "42501" });
        expect(byLabel[label].rows).toBeUndefined();
      }
      // Ask the child to close its own connection so its IPC channel drains.
      child.send("exit");
      await new Promise(resolve => child.once("exit", resolve));
    } finally { await l.close(); }
  }, 45000);

  it("cannot be spoofed with a forged GUC, a shadowing temp object, or a hijacked search_path", async () => {
    const l = await lab();
    try {
      const g = generation();
      await l.admit(3, g);
      const client = l.runClient(); await client.connect();
      // The workload role CAN set custom GUCs - proven - so they are never used
      // for authorization. Setting one must change nothing.
      const setGuc = await client.query(`SELECT set_config('jata.fence_slot', '3', false)`).then(() => "allowed", error => code(error));
      expect(setGuc).toBe("allowed");
      expect(await client.query(`SELECT current_setting('jata.fence_slot', true) AS v`).then(row => row.rows[0].v)).toBe("3");
      expect(await l.read(client, 3)).toMatchObject(unauthorized);
      // A forged generation string is just a failed predicate.
      await client.query("BEGIN");
      expect(await client.query(`SELECT ${l.schema}.claim(3, $1)`, [generation()]).then(() => "ok", error => code(error))).toBe("42501");
      await client.query("ROLLBACK");
      // Shadowing: a temp table with the same name must not satisfy the reader.
      await client.query(`CREATE TEMP TABLE secret_value (slot int, id int, value text)`);
      expect(await l.read(client, 3)).toMatchObject(unauthorized);
      expect(await client.query(`SELECT * FROM ${l.schema}.v_read_secret`).then(() => null, error => (error as { code: string }).code)).toBe("42501");
      // search_path hijack: unqualified references are a caller problem, but the
      // schema-qualified entry point still targets the real objects.
      await client.query("SET search_path = pg_temp, public");
      expect(await l.read(client, 3)).toMatchObject(unauthorized);
      await client.query("RESET search_path");
      // The workload role cannot install objects in the fixture schema at all.
      const create = await client.query(`CREATE TABLE ${l.schema}.evil (x int)`).then(() => null, error => error as { code: string });
      expect(create?.code).toBe("42501");
      // A materialized view of the protected table would copy rows and escape
      // RLS, so the workload role must not be able to create one, and must not be
      // granted SELECT on any such object.
      const matview = await client.query(`CREATE MATERIALIZED VIEW ${l.schema}.mv AS SELECT * FROM ${l.schema}.secret_value`)
        .then(() => null, error => error as { code: string });
      expect(matview?.code).toBe("42501");
    } finally { await l.close(); }
  }, 45000);

  it("makes revocation wait for live authorized readers, then blocks them immediately after commit", async () => {
    const l = await lab();
    try {
      const g = generation();
      await l.admit(1, g);
      await l.seed(1, 1, "live");
      const reader = l.runClient(); await reader.connect();
      await reader.query("BEGIN"); await reader.query(`SELECT ${l.schema}.claim(1, $1)`, [g]);
      expect(await l.read(reader, 1)).toMatchObject({ ok: true, rows: 1 });
      // The revocation is requested and blocks on the reader's row lock. It is
      // not completed: the slot still advertises the same active generation.
      const request = l.operator.query("BEGIN").then(() => l.operator.query(`SELECT ${l.schema}.revoke(1, $1)`, [g]));
      const pending = await Promise.race([request.then(() => "returned"), delay(700).then(() => "blocked")]);
      expect(pending).toBe("blocked");
      expect(await l.slot(1)).toMatchObject({ state: "ACTIVE", generation: g });
      // The live reader keeps working until it ends its own transaction.
      expect(await l.read(reader, 1)).toMatchObject({ ok: true, rows: 1 });
      await reader.query("COMMIT");
      await request;
      // Function returned is still not revocation: uncommitted state is invisible.
      expect(await l.slot(1)).toMatchObject({ state: "ACTIVE", generation: g });
      await l.operator.query("COMMIT");
      expect(await l.slot(1)).toMatchObject({ state: "REVOKED", generation: null });
      expect(await l.read(reader, 1)).toMatchObject(unauthorized);
      expect(await l.write(reader, 1, 2, "after")).toMatchObject(unauthorized);
      // A rolled-back transaction may not inherit authorization, and the ended
      // generation stays single-use for reads as well as writes.
      await reader.query("BEGIN");
      expect(await reader.query(`SELECT ${l.schema}.claim(1, $1)`, [g]).then(() => "ok", error => code(error))).toBe("42501");
      await reader.query("ROLLBACK");
      expect(await l.read(reader, 1)).toMatchObject(unauthorized);
    } finally { await l.close(); }
  }, 45000);

  it("holds the assertion across savepoint rollback and releases it on full rollback", async () => {
    const l = await lab();
    try {
      const g = generation();
      await l.admit(4, g);
      const client = l.runClient(); await client.connect();
      await client.query("BEGIN"); await client.query(`SELECT ${l.schema}.claim(4, $1)`, [g]);
      await client.query("SAVEPOINT sp");
      expect(await l.write(client, 4, 1, "savepoint")).toMatchObject({ ok: true });
      await client.query("ROLLBACK TO SAVEPOINT sp");
      // The claim still holds after a savepoint rollback (it was taken before it).
      expect(await l.read(client, 4)).toMatchObject({ ok: true, rows: 0 });
      await client.query("ROLLBACK");
      // A full rollback ends the transaction, so the assertion is gone. No
      // authorization survives, and the stamp is rolled back with it.
      expect(await l.read(client, 4)).toMatchObject(unauthorized);
      await client.query("BEGIN");
      expect(await client.query(`SELECT ${l.schema}.claim(4, $1)`, [g]).then(() => "ok", error => code(error))).toBe("ok");
      expect(await l.read(client, 4)).toMatchObject({ ok: true, rows: 0 });
      await client.query("ROLLBACK");
    } finally { await l.close(); }
  }, 45000);

  it("behaves consistently at every isolation level and gives concurrent readers an explicit answer", async () => {
    const l = await lab();
    try {
      for (const [index, isolation] of ["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"].entries()) {
        const slot = 5 + index; // one slot per isolation level
        const g = generation();
        await l.admit(slot, g);
        await l.seed(slot, 1, `${isolation}-one`);
        const reader = l.runClient(); await reader.connect();
        await reader.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        await reader.query(`SELECT ${l.schema}.claim($1, $2)`, [slot, g]);
        // A second authorized reader inside the same generation is blocked by the
        // row lock; it must fail explicitly rather than read a stale snapshot.
        const concurrent = l.runClient(); await concurrent.connect();
        await concurrent.query("BEGIN");
        await concurrent.query("SET LOCAL lock_timeout = '700ms'");
        // Same generation, another transaction: refused by the server (either the
        // lock timeout while the holder lives, or 42501 once it is spent).
        const secondClaim = await concurrent.query(`SELECT ${l.schema}.claim($1, $2)`, [slot, g]).then(() => "ok", error => code(error));
        expect(["55P03", "42501"]).toContain(secondClaim);
        // A failed statement aborts that transaction, so a follow-up there would
        // report 25P02 rather than 42501. Roll back first: the *durable* answer
        // for an unauthorized connection is the explicit authorization error.
        await concurrent.query("ROLLBACK");
        expect(await l.read(concurrent, slot)).toMatchObject(unauthorized);
        // Reads inside the claim succeed at every level.
        const inside = await l.read(reader, slot);
        expect(inside, `${isolation} authorized read`).toMatchObject({ ok: true, rows: 1 });
        // A row committed by another writer after the claim is visible at READ
        // COMMITTED and snapshot-hidden at REPEATABLE READ/SERIALIZABLE. Both are
        // legitimate: visibility is not authorization.
        await l.seed(slot, 2, `${isolation}-two`);
        const after = await l.read(reader, slot);
        expect(after).toMatchObject({ ok: true });
        if (isolation === "READ COMMITTED") expect(after).toMatchObject({ rows: 2 });
        else expect(after).toMatchObject({ rows: 1 });
        await reader.query("COMMIT").catch(() => {});
        // After its own commit the same connection is unauthorized: explicit error.
        expect(await l.read(reader, slot)).toMatchObject(unauthorized);
        await reader.end();
        await l.revoke(slot, g);
        // Repeated stale attempts from a fresh connection stay refused; no
        // capacity is consumed and no attempt returns rows.
        for (let attempt = 0; attempt < 3; attempt++) {
          const retry = l.runClient(); await retry.connect();
          expect(await l.read(retry, slot)).toMatchObject(unauthorized);
          await retry.end();
        }
      }
    } finally { await l.close(); }
  }, 60000);
});
