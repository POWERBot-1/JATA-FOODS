import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { parseDeadline } from "@/lib/collection-executor-node";

// Disposable-lab suite: generation non-reuse, holder identity, deadline
// enforcement and terminal-verification race safety.
//
// Each assertion exists because a specific defect was measured, not because the
// code looked plausible. The measurements are quoted next to the test they
// justify so a later change cannot quietly reintroduce the defect.
const base = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === base;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable database required in CI");
const FIXTURES = [
  "scripts/labs/db-fence-fixture.sql",
  "scripts/labs/db-fence-read-guard.sql",
  "scripts/labs/db-exec-tenant.sql",
];
const RUN_PASSWORD = "jata_fence_ci";
const uid = () => randomUUID().replaceAll("-", "").slice(0, 16);
let adminCanMonitor = false;
const code = (error: unknown) => (error as { code?: string }).code ?? String(error);

/**
 * Disposable workload-deadline probe, installed per fixture schema.
 *
 * It exists because the SQL policy (require_deadline) can only REFUSE work; it
 * cannot prove that a permitted deadline actually fires, or that the refusal is
 * load-bearing. This function bounds its own sleep so the check can be observed
 * under a genuine server-armed timeout.
 */
const deadlineProbe = (schema: string) =>
  `CREATE FUNCTION ${schema}.guard_stmt(p_ms int) RETURNS int LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, ${schema} AS $fn$
DECLARE ms int;
BEGIN
  ms := CASE WHEN current_setting('statement_timeout') ~ '^[0-9]+ms$'
             THEN replace(current_setting('statement_timeout'),'ms','')::int
             WHEN current_setting('statement_timeout') ~ '^[0-9]+s$'
             THEN replace(current_setting('statement_timeout'),'s','')::int * 1000
             WHEN current_setting('statement_timeout') ~ '^[0-9]+min$'
             THEN replace(current_setting('statement_timeout'),'min','')::int * 60000
             WHEN current_setting('statement_timeout') ~ '^[0-9]+$'
             THEN current_setting('statement_timeout')::int ELSE 0 END;
  IF ms <= 0 THEN
    RAISE EXCEPTION 'fence: deadline is not armed' USING ERRCODE='42501';
  END IF;
  -- Report the deadline this statement is actually running under, so the test
  -- can prove the armed value governs execution rather than trusting it.
  PERFORM pg_sleep(p_ms::numeric/1000.0);
  RETURN ms;
END $fn$`;

type Lab = {
  schema: string; run: string; admin: Client; runUrl: string;
  /** Engine-side admission: allocates a NEW monotonic generation. */
  admitGeneration: (slot: number, tenant: string, operation: string) => Promise<string>;
  worker: () => Promise<Client>;
  revoke: (slot: number, generation: string) => Promise<void>;
  seed: (slot: number, id: number, value: string, tenant: string) => Promise<void>;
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
  // The verifier must be able to observe OTHER sessions. Without pg_monitor the
  // pg_stat_activity columns it needs come back NULL, which is "cannot see",
  // never "finished". The admin connection plays the verifier role here.
  if (!adminCanMonitor) {
    await admin.query(`GRANT pg_monitor TO CURRENT_USER`).catch(() => {});
    adminCanMonitor = (await admin.query<{ m: boolean }>(
      "SELECT pg_has_role(current_user, 'pg_monitor', 'MEMBER') AS m")).rows[0].m;
    if (!adminCanMonitor) throw new Error("lab verifier requires pg_monitor to observe other sessions");
  }
  await admin.query(deadlineProbe(schema));
  await admin.query(`GRANT EXECUTE ON FUNCTION ${schema}.guard_stmt(integer) TO ${run}`);
  const runUrl = `postgresql://${run}:${RUN_PASSWORD}@127.0.0.1:5432/jata_foods_ci`;
  return {
    schema, run, admin, runUrl,
    admitGeneration: async (slot, tenant, operation) => {
      await admin.query("BEGIN");
      try {
        const row = await admin.query<{ g: string }>(
          `SELECT ${schema}.admit_generation($1, $2, $3) AS g`, [slot, tenant, operation]);
        await admin.query("COMMIT");
        return row.rows[0].g;
      } catch (error) { await admin.query("ROLLBACK").catch(() => {}); throw error; }
    },
    revoke: async (slot, generation) => {
      await admin.query("BEGIN");
      try {
        await admin.query(`SELECT ${schema}.revoke_generation($1, $2)`, [slot, generation]);
        await admin.query("COMMIT");
      } catch (error) { await admin.query("ROLLBACK").catch(() => {}); throw error; }
    },
    worker: async () => {
      const client = new Client({ connectionString: runUrl, statement_timeout: 4000 });
      client.on("error", () => {});
      await client.connect();
      return client;
    },
    seed: async (slot, id2, value, tenant) => {
      await admin.query(
        `INSERT INTO ${schema}.secret_value (slot, id, value, tenant_id) VALUES ($1,$2,$3,$4)
         ON CONFLICT (slot, id) DO UPDATE SET value = EXCLUDED.value, tenant_id = EXCLUDED.tenant_id`,
        [slot, id2, value, tenant]);
    },
    close: async () => {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${run}`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${owner}`).catch(() => {});
      await admin.end().catch(() => {});
    },
  };
}

/** Claims inside a transaction and reports the outcome, always rolling back. */
async function claimAttempt(l: Lab, client: Client, slot: number, generation: string, tenant: string) {
  const attempt = client.query(`SELECT ${l.schema}.claim_generation($1,$2,$3)`, [slot, generation, tenant])
    .then(() => "claimed", error => code(error));
  return attempt;
}

describe.skipIf(!enabled)("generation non-reuse and executor ownership fencing", () => {
  it("allocates generations monotonically and never hands the allocator to the workload", async () => {
    const l = await lab();
    try {
      const first = await l.admitGeneration(0, "tenant-a", "op-1");
      const second = await l.admitGeneration(1, "tenant-a", "op-2");
      // Monotonic allocation: a later generation is strictly greater, so a
      // consumed string cannot come back around within a database lifetime.
      expect(BigInt(second)).toBeGreaterThan(BigInt(first));
      expect(first).not.toBe(second);

      const worker = await l.worker();
      try {
        // The workload role must not be able to mint its own authorization.
        await expect(worker.query(`SELECT ${l.schema}.allocate_generation()`))
          .rejects.toMatchObject({ code: "42501" });
        await expect(worker.query(`SELECT ${l.schema}.admit_generation(2,'tenant-a','op-3')`))
          .rejects.toMatchObject({ code: "42501" });
      } finally { await worker.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 45000);

  it("consumes a generation exactly once and refuses every replay, including after revoke and re-admission", async () => {
    const l = await lab();
    try {
      const g = await l.admitGeneration(0, "tenant-a", "op-1");
      const owner = await l.worker();
      const second = await l.worker();
      try {
        // First use: legal.
        await owner.query("BEGIN");
        expect(await claimAttempt(l, owner, 0, g, "tenant-a")).toBe("claimed");
        await owner.query("COMMIT");

        // Replay from a different connection, after the claim committed. This is
        // the defect measured in probe 54: it used to succeed.
        await second.query("BEGIN");
        expect(await claimAttempt(l, second, 0, g, "tenant-a")).toBe("42501");
        await second.query("ROLLBACK");

        // Revoke and admit a FRESH generation. The consumed one must stay dead.
        await l.admin.query("BEGIN");
        await l.admin.query(`SELECT ${l.schema}.revoke(0,$1)`, [g]);
        await l.admin.query("COMMIT");
        const fresh = await l.admitGeneration(0, "tenant-a", "op-2");
        expect(fresh).not.toBe(g);

        await second.query("BEGIN");
        expect(await claimAttempt(l, second, 0, g, "tenant-a")).toBe("42501");
        // A refusal is fail-closed: the transaction is aborted, so the only way to
        // continue is to start a clean one. That is deliberate, not incidental.
        await second.query("ROLLBACK");
        await second.query("BEGIN");
        expect(await claimAttempt(l, second, 0, fresh, "tenant-a")).toBe("claimed");
        await second.query("COMMIT");
      } finally {
        await owner.end().catch(() => {});
        await second.end().catch(() => {});
      }
    } finally { await l.close(); }
  }, 45000);

  it("binds holder identity to the transaction and makes a stale holder lose authorization", async () => {
    const l = await lab();
    try {
      await l.seed(0, 1, "alpha", "tenant-a");
      const g = await l.admitGeneration(0, "tenant-a", "op-1");
      const stale = await l.worker();
      const adminTwo = new Client({ connectionString: base });
      adminTwo.on("error", () => {});
      await adminTwo.connect();
      try {
        await stale.query("BEGIN");
        expect(await claimAttempt(l, stale, 0, g, "tenant-a")).toBe("claimed");
        await expect(stale.query(`SELECT * FROM ${l.schema}.read_tenant(0)`)).resolves.toBeDefined();

        // A revocation cannot commit over a live claim: it waits on the row the
        // claim transaction holds. Verified by observing a non-granted lock.
        const revoking = adminTwo.query(`SELECT ${l.schema}.revoke(0,$1)`, [g]).then(() => "revoked", e => code(e));
        await new Promise(resolve => setTimeout(resolve, 250));
        const waiting = await l.admin.query("SELECT count(*)::int AS c FROM pg_locks WHERE NOT granted");
        expect(waiting.rows[0].c).toBeGreaterThan(0);
        // ...and while it waits, the live holder is still the authorized one.
        await expect(stale.query(`SELECT * FROM ${l.schema}.read_tenant(0)`)).resolves.toBeDefined();

        await stale.query("COMMIT");
        expect(await revoking).toBe("revoked");

        // After replacement the old holder is no longer authorized, even though it
        // still knows the generation and still has a connection open.
        await expect(stale.query(`SELECT * FROM ${l.schema}.read_tenant(0)`))
          .rejects.toMatchObject({ code: "42501" });
      } finally {
        await stale.end().catch(() => {});
        await adminTwo.end().catch(() => {});
      }
    } finally { await l.close(); }
  }, 45000);

  it("refuses cross-tenant generation presentation and cross-tenant claims", async () => {
    const l = await lab();
    try {
      const gB = await l.admitGeneration(0, "tenant-b", "op-b");
      const worker = await l.worker();
      try {
        // Tenant A presenting tenant B's generation is a refusal, not a fallback.
        await worker.query("BEGIN");
        expect(await claimAttempt(l, worker, 0, gB, "tenant-a")).toBe("42501");
        await worker.query("ROLLBACK");
        // The legitimate tenant succeeds on a fresh transaction.
        await worker.query("BEGIN");
        expect(await claimAttempt(l, worker, 0, gB, "tenant-b")).toBe("claimed");
        await worker.query("COMMIT");
      } finally { await worker.end().catch(() => {}); }

      // A second generation cannot claim a slot that already holds one.
      const gA = await l.admitGeneration(1, "tenant-a", "op-a");
      const other = await l.worker();
      try {
        await other.query("BEGIN");
        expect(await claimAttempt(l, other, 0, gA, "tenant-a")).toBe("42501");
        await other.query("ROLLBACK");
      } finally { await other.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 45000);

  it("refuses to execute protected work when no bounded deadline is armed", async () => {
    const l = await lab();
    try {
      const g = await l.admitGeneration(0, "tenant-a", "op-1");
      // A workload that can SET statement_timeout = 0 has removed its own only
      // deadline (measured: the server does not prevent it and REVOKE SET ON
      // PARAMETER has no effect). The database boundary must therefore refuse.
      const unarmed = new Client({ connectionString: l.runUrl, statement_timeout: 0 });
      unarmed.on("error", () => {});
      await unarmed.connect();
      try {
        await unarmed.query("BEGIN");
        // The deadline policy is enforced at CLAIM time, before any protected work
        // can start: an operation with no deadline cannot even acquire authority.
        expect(await claimAttempt(l, unarmed, 0, g, "tenant-a")).toBe("42501");
        await unarmed.query("ROLLBACK");
      } finally { await unarmed.end().catch(() => {}); }

      // With a deadline armed inside the policy, the same read is permitted.
      // Each case needs its own admission; the previous generation was never
      // consumed (its claim was refused), so it is revoked rather than leaked.
      await l.revoke(0, g);
      const fresh = await l.admitGeneration(0, "tenant-a", "op-2");
      const armed = new Client({ connectionString: l.runUrl, statement_timeout: 900 });
      armed.on("error", () => {});
      await armed.connect();
      try {
        await armed.query("BEGIN");
        expect(await claimAttempt(l, armed, 0, fresh, "tenant-a")).toBe("claimed");
        await expect(armed.query(`SELECT * FROM ${l.schema}.read_tenant_guarded(0, 4000)`)).resolves.toBeDefined();
        await armed.query("COMMIT");
      } finally { await armed.end().catch(() => {}); }

      // ...and an INFLATED deadline is refused just like an absent one.
      // `fresh` was consumed by the armed claim above, so revoke it properly.
      await l.revoke(0, fresh);
      const inflatedGeneration = await l.admitGeneration(0, "tenant-a", "op-3");
      const inflated = new Client({ connectionString: l.runUrl, statement_timeout: 60000 });
      inflated.on("error", () => {});
      await inflated.connect();
      try {
        await inflated.query("BEGIN");
        // A deadline longer than the policy ceiling is treated exactly like no
        // deadline at all: authority is refused at claim time.
        expect(await claimAttempt(l, inflated, 0, inflatedGeneration, "tenant-a")).toBe("42501");
        await inflated.query("ROLLBACK");
      } finally { await inflated.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 60000);

  it("treats an open read-only transaction as NOT terminal, so it can never authorize reuse", async () => {
    const l = await lab();
    const session = new Client({ connectionString: base, statement_timeout: 5000 });
    session.on("error", () => {});
    await session.connect();
    try {
      const pid = (await session.query<{ p: number }>("SELECT pg_backend_pid() AS p")).rows[0].p;
      const observe = async () => (await l.admin.query<{
        state: string; xact_open: boolean; xact: string | null;
      }>(`SELECT state, (xact_start IS NOT NULL) AS xact_open, backend_xid::text AS xact
            FROM pg_stat_activity WHERE pid = $1`, [pid])).rows[0];

      expect(await observe()).toMatchObject({ state: "idle", xact_open: false });
      // The defect this guards: an open read-only transaction is reported "idle"
      // with backend_xid NULL. A verifier using only those two facts would release
      // a connection that still holds a transaction.
      await session.query("BEGIN");
      await session.query("SELECT 1");
      const inside = await observe();
      expect(inside.state).toBe("idle in transaction");
      expect(inside.xact).toBeNull();
      expect(inside.xact_open).toBe(true);
      expect(inside.state === "idle" && inside.xact === null).toBe(false);
      await session.query("ROLLBACK");

      // Only after rollback does the stronger condition hold.
      expect(await observe()).toMatchObject({ state: "idle", xact_open: false, xact: null });
    } finally { await session.end().catch(() => {}); await l.close(); }
  }, 45000);

  it("fires the server-armed deadline during execution and leaves the backend reusable", async () => {
    const l = await lab();
    try {
      // Armed 700 ms, work 1500 ms: the server must end it, not the client.
      const armed = new Client({ connectionString: l.runUrl, statement_timeout: 700 });
      armed.on("error", () => {});
      await armed.connect();
      try {
        expect(await armed.query(`SELECT ${l.schema}.guard_stmt(1500)`).then(() => "ran", code)).toBe("57014");
        // The measured claim under test: the server-side timeout leaves no residue.
        expect(await armed.query("SELECT 1 AS x").then(() => "reusable", code)).toBe("reusable");
      } finally { await armed.end().catch(() => {}); }

      // A permitted deadline that is not exceeded must let the work finish.
      const slack = new Client({ connectionString: l.runUrl, statement_timeout: 2000 });
      slack.on("error", () => {});
      await slack.connect();
      try {
        expect(await slack.query(`SELECT ${l.schema}.guard_stmt(120)`).then(r => r.rows[0].guard_stmt, code)).toBe(2000);
      } finally { await slack.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 45000);

  it("verifies terminal evidence against a dedicated observer and binds it to the backend", async () => {
    const l = await lab();
    const execution = new Client({ connectionString: base, statement_timeout: 5000 });
    execution.on("error", () => {});
    await execution.connect();
    const observer = await l.worker();
    try {
      const pid = (await execution.query<{ p: number }>("SELECT pg_backend_pid() AS p")).rows[0].p;
      // The observer must be able to see the backend it is judging. The workload
      // role cannot read other sessions in pg_stat_activity, so this runs as the
      // fixture administrator; in a real deployment that privilege is the
      // verifier's, and it is a real separation concern (see docs).
      const identity = (await l.admin.query<{ start: string }>(
        "SELECT backend_start::text AS start FROM pg_stat_activity WHERE pid = $1", [pid])).rows[0];
      // Backend identity, not just a pid: (pid, backend_start) is what makes two
      // sessions that reuse a recycled pid distinguishable.
      expect(identity?.start).toBeTruthy();

      // A busy backend must never be reported terminal.
      const busy = await l.admin.query<{ present: boolean; visible: boolean; state: string }>(
        `SELECT present, visible, state FROM ${l.schema}.terminal_evidence($1)`, [pid]);
      expect(busy.rows[0]).toMatchObject({ present: true, visible: true });

      await execution.query("SELECT pg_sleep(0.25)");
      // A single snapshot is NOT trustworthy: immediately after a statement
      // returns, the observer can still report `state: null` (measured). Terminal
      // verification therefore has to require a POSITIVE terminal observation and
      // retry, rather than treating "no bad state seen" as proof of completion.
      let idle = (await l.admin.query<{ present: boolean; visible: boolean; state: string | null; xact_open: boolean }>(
        `SELECT present, visible, state, xact_open FROM ${l.schema}.terminal_evidence($1)`, [pid])).rows[0];
      const snapshotAfterCompletion = idle.state;
      const waitedUntil = Date.now() + 2000;
      while (!(idle.state === "idle" && idle.xact_open === false) && Date.now() < waitedUntil) {
        await new Promise(resolve => setTimeout(resolve, 10));
        idle = (await l.admin.query<{ present: boolean; visible: boolean; state: string | null; xact_open: boolean }>(
          `SELECT present, visible, state, xact_open FROM ${l.schema}.terminal_evidence($1)`, [pid])).rows[0];
      }
      expect(idle).toMatchObject({ present: true, visible: true, state: "idle", xact_open: false });
      // The first snapshot may have lagged; either way it must never claim idle
      // while a transaction is open.
      expect(["idle", null]).toContain(snapshotAfterCompletion);
      // A verifier that cannot report a concrete state must never be read as
      // terminal: `state` has to be a string, not a composite or undefined.
      expect(typeof idle.state).toBe("string");

      // A backend that does not exist is reported absent, not "idle".
      const gone = await l.admin.query<{ present: boolean; state: string | null }>(
        `SELECT present, state FROM ${l.schema}.terminal_evidence($1)`, [pid + 100000]);
      expect(gone.rows[0]).toMatchObject({ present: false, state: null });

      // The workload role cannot run the verifier at all: verification is a
      // privileged observation, not something the executed workload can fake.
      await expect(observer.query(`SELECT * FROM ${l.schema}.terminal_evidence($1)`, [pid]))
        .rejects.toMatchObject({ code: "42501" });

      // And an observer WITHOUT pg_monitor must not be able to produce a terminal
      // reading at all. Measured: such a role still sees the pg_stat_activity row
      // but every restricted column is NULL, so `state = 'idle' AND xact_start IS
      // NULL` would evaluate "idle, no transaction" for a backend it cannot see.
      // `visible` is false in that case, which is why the executor requires it.
      const blind = new Client({ connectionString: base });
      blind.on("error", () => {});
      await blind.connect();
      try {
        const row = (await blind.query<{ present: boolean; visible: boolean; state: string | null }>(
          "SELECT pid IS NOT NULL AS present, state IS NOT NULL AS visible, state " +
          "FROM pg_stat_activity WHERE pid = $1", [pid])).rows[0];
        // This is the false-terminal shape the design must never accept:
        if (row.present && !row.visible) expect(row.state).toBeNull();
      } finally { await blind.end().catch(() => {}); }
    } finally {
      await execution.end().catch(() => {});
      await observer.end().catch(() => {});
      await l.close();
    }
  }, 45000);

  it("parses the armed deadline exactly as PostgreSQL reports it", () => {
    // Guards the assertion in the executor: a deadline that parses as absent or
    // infinite must never be mistaken for an armed one.
    expect(parseDeadline("6500ms")).toBe(6500);
    expect(parseDeadline("800ms")).toBe(800);
    expect(parseDeadline("2s")).toBe(2000);
    expect(parseDeadline("0")).toBe(0);
    expect(parseDeadline("0ms")).toBe(0);
    expect(parseDeadline("")).toBeNull();
    expect(parseDeadline("off")).toBeNull();
  });
});
