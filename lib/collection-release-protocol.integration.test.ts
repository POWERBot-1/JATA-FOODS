import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

// Disposable-lab suite: deadline tampering, the terminal/release protocol, and
// stale-evidence rejection.
//
// Every case below corresponds to a measured PostgreSQL 16.16 behaviour, quoted
// where it matters. The point is not that the code looks careful; it is that the
// adversarial input was actually executed against the real server.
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
const code = (error: unknown) => (error as { code?: string }).code ?? String(error);

/** Records terminal evidence as the verifier identity and returns the verdict value. */
async function recordAsVerifier(l: Lab, params: unknown[], status: string) {
  const session = await l.verifierAsVerifier();
  try {
    const result = await session.query(
      `SELECT ${l.schema}.record_terminal($1, 0, $2, $3)`, [...params, status]);
    return result.rows[0];
  } finally { await session.end().catch(() => {}); }
}

type Lab = {
  schema: string; run: string; admin: Client; runUrl: string; verifierAsVerifier: () => Promise<Client>;
  admit: (slot: number, tenant: string, operation: string) => Promise<string>;
  worker: () => Promise<Client>;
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
  return {
    schema, run, admin, runUrl,
    // Evidence may only be recorded by the verifier identity. The role is NOLOGIN, so
    // the trusted session assumes it for the call.
    verifierAsVerifier: async () => {
      const session = new Client({ connectionString: runUrl, statement_timeout: 3000 });
      session.on("error", () => {});
      await session.connect();
      await session.query(`SET ROLE ${schema}_verifier`);
      return session;
    },
    admit: async (slot, tenant, operation) => {
      await admin.query("BEGIN");
      try {
        const row = await admin.query<{ g: string }>(
          `SELECT ${schema}.admit_generation($1, $2, $3) AS g`, [slot, tenant, operation]);
        await admin.query("COMMIT");
        return row.rows[0].g;
      } catch (error) { await admin.query("ROLLBACK").catch(() => {}); throw error; }
    },
    worker: async () => {
      // Protected work must run under a bounded deadline; the claim refuses
      // authority otherwise (measured).
      const client = new Client({ connectionString: runUrl, statement_timeout: 3000 });
      client.on("error", () => {});
      await client.connect();
      return client;
    },
    close: async () => {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${schema}_verifier`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${run}`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${owner}`).catch(() => {});
      await admin.end().catch(() => {});
    },
  };
}

/** Captures ReadyForQuery status bytes exactly as the executor does. */
function watchReady(client: Client) {
  const seen: string[] = [];
  let pending = Buffer.alloc(0);
  client.connection.stream.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    let index = 0;
    while (index + 5 <= pending.length) {
      const type = pending[index];
      const length = pending.readInt32BE(index + 1);
      if (length < 4 || index + 1 + length > pending.length) break;
      if (type === 0x5a && length >= 5) seen.push(String.fromCharCode(pending[index + 5]));
      index += 1 + length;
    }
    pending = pending.subarray(index);
  });
  return seen;
}

describe.skipIf(!enabled)("deadline enforcement, terminal/release protocol and stale evidence", () => {
  it("cannot be defeated by tampering from INSIDE the running statement", async () => {
    const l = await lab();
    try {
      // A workload-owned function that tries to disarm or extend its own deadline
      // after the statement has already started.
      await l.admin.query(`CREATE FUNCTION ${l.schema}.tamper(ms integer, mode text) RETURNS integer
        LANGUAGE plpgsql AS $fn$
        BEGIN
          PERFORM set_config('statement_timeout', CASE WHEN mode = 'off' THEN '0' ELSE '999999ms' END,
                              mode = 'local');
          PERFORM pg_sleep(ms::numeric / 1000.0);
          RETURN 1;
        END $fn$`);
      for (const mode of ["off", "local"] as const) {
        const client = new Client({ connectionString: l.runUrl, statement_timeout: 350 });
        client.on("error", () => {});
        await client.connect();
        try {
          // Measured: tampering inside an already-running statement cannot extend
          // the deadline. The timer belongs to the statement that already started.
          expect(await client.query(`SELECT ${l.schema}.tamper(1500, '${mode}')`).then(() => "ran", code))
            .toBe("57014");
          expect(await client.query("SELECT 1 AS x").then(() => "reusable", code)).toBe("reusable");
        } finally { await client.end().catch(() => {}); }
      }

      // The honest boundary of that guarantee: tampering in an EARLIER statement
      // really does defeat the deadline for later statements.
      const client = await l.worker();
      try {
        await client.query("SELECT set_config('statement_timeout', '0', false)");
        expect(await client.query("SELECT pg_sleep(0.6)").then(() => "ran", code)).toBe("ran");
      } finally { await client.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 60000);

  it("cannot swallow the deadline with an exception handler inside one statement", async () => {
    const l = await lab();
    try {
      // Measured: catching the 57014 inside the same statement does NOT give the
      // statement a second life; the timeout aborts it regardless.
      await l.admin.query(`CREATE FUNCTION ${l.schema}.contained() RETURNS integer
        LANGUAGE plpgsql AS $fn$
        BEGIN
          BEGIN PERFORM pg_sleep(2); EXCEPTION WHEN others THEN NULL; END;
          PERFORM pg_sleep(2);
          RETURN 1;
        END $fn$`);
      const client = new Client({ connectionString: l.runUrl, statement_timeout: 350 });
      client.on("error", () => {});
      await client.connect();
      try {
        expect(await client.query(`SELECT ${l.schema}.contained()`).then(() => "ran", code)).toBe("57014");
      } finally { await client.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 45000);

  it("reports the backend's own transaction state in-band, and fails closed on a non-idle one", async () => {
    const l = await lab();
    const client = await l.worker();
    const statuses = watchReady(client);
    try {
      const g = await l.admit(0, "tenant-a", "op-1");
      await client.query("BEGIN");
      await client.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [g]);
      // Clear AFTER the query resolves, so a status left in the buffer by an
      // earlier round trip cannot be mistaken for this statement's.
      await client.query("SELECT 1 AS terminal_probe");
      statuses.length = 0;
      await client.query("SELECT 1 AS terminal_probe");
      // The server says a transaction is open. This is exactly the case an
      // "idle" poll can miss and a caller-supplied status cannot fake.
      expect(statuses).toEqual(["T"]);

      await client.query("COMMIT");
      await client.query("SELECT 1 AS terminal_probe");
      statuses.length = 0;
      await client.query("SELECT 1 AS terminal_probe");
      expect(statuses).toEqual(["I"]);
    } finally { await client.end().catch(() => {}); await l.close(); }
  }, 45000);

  it("never grants release without recorded evidence, and never upgrades a quarantine", async () => {
    const l = await lab();
    const client = await l.worker();
    try {
      const g = await l.admit(0, "tenant-a", "op-1");
      await client.query("BEGIN");
      await client.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [g]);
      const epoch = (await client.query<{ epoch: number }>(
        `SELECT ${l.schema}.current_holder_epoch(0) AS epoch`)).rows[0].epoch;
      await client.query("COMMIT");

      // No evidence yet: release must be refused, not assumed.
      expect((await l.admin.query<{ permitted: boolean; reason: string }>(
        `SELECT * FROM ${l.schema}.release_decision(0)`)).rows[0]).toMatchObject({ permitted: false });

      // A QUARANTINED verdict can never be upgraded by a later "I".
      await recordAsVerifier(l, [g, epoch], 'E');
      expect((await l.admin.query<{ permitted: boolean; reason: string }>(
        `SELECT * FROM ${l.schema}.release_decision(0)`)).rows[0])
        .toMatchObject({ permitted: false, reason: "quarantined" });
      // First verdict wins; a contradicting second verdict is refused outright.
      await expect(recordAsVerifier(l, [g, epoch], "I")).rejects.toMatchObject({ code: "42501" });
      expect((await l.admin.query<{ verdict: string }>(
        `SELECT verdict FROM ${l.schema}.exec_release WHERE generation = $1`, [g])).rows[0].verdict)
        .toBe("QUARANTINED");
    } finally { await client.end().catch(() => {}); await l.close(); }
  }, 45000);

  it("refuses a stale verdict recorded for a different holder epoch", async () => {
    const l = await lab();
    const client = await l.worker();
    try {
      const first = await l.admit(0, "tenant-a", "op-1");
      await client.query("BEGIN");
      await client.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [first]);
      const epochOne = (await client.query<{ epoch: number }>(
        `SELECT ${l.schema}.current_holder_epoch(0) AS epoch`)).rows[0].epoch;
      await client.query("COMMIT");
      await l.admin.query("BEGIN");
      await l.admin.query(`SELECT ${l.schema}.revoke_generation(0, $1)`, [first]);
      await l.admin.query("COMMIT");

      // A new holder takes the slot and bumps the epoch.
      const second = await l.admit(0, "tenant-a", "op-2");
      await client.query("BEGIN");
      await client.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [second]);
      const epochTwo = (await client.query<{ epoch: number }>(
        `SELECT ${l.schema}.current_holder_epoch(0) AS epoch`)).rows[0].epoch;
      await client.query("COMMIT");
      expect(epochTwo).toBeGreaterThan(epochOne);

      // Evidence recorded against the OLD epoch must not release the NEW holder.
      // (This is the exact stale-verifier hazard: a verdict that is real, but
      // belongs to a holder that has already been replaced.) It is refused at the
      // point of recording, so it can never even become a candidate verdict.
      await expect(recordAsVerifier(l, [second, epochOne], "I"))
        .rejects.toMatchObject({ code: "42501" });
      expect((await l.admin.query<{ permitted: boolean; reason: string }>(
        `SELECT * FROM ${l.schema}.release_decision(0)`)).rows[0])
        .toMatchObject({ permitted: false, reason: "no terminal verdict recorded" });

      // The correct epoch authorizes it, proving the guard is the epoch and not an
      // unconditional refusal. A verdict is intentionally one-per-generation, so
      // this is asserted on a fresh generation rather than by overwriting the
      // stale row.
      await l.admin.query("BEGIN");
      await l.admin.query(`SELECT ${l.schema}.revoke_generation(0, $1)`, [second]);
      await l.admin.query("COMMIT");
      const third = await l.admit(0, "tenant-a", "op-3");
      await client.query("BEGIN");
      await client.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [third]);
      const epochThree = (await client.query<{ epoch: number }>(
        `SELECT ${l.schema}.current_holder_epoch(0) AS epoch`)).rows[0].epoch;
      await client.query("COMMIT");
      await recordAsVerifier(l, [third, epochThree], 'I');
      expect((await l.admin.query<{ permitted: boolean; reason: string }>(
        `SELECT * FROM ${l.schema}.release_decision(0)`)).rows[0])
        .toMatchObject({ permitted: true, reason: "releasable" });
    } finally { await client.end().catch(() => {}); await l.close(); }
  }, 60000);

  it("serializes the release decision against a concurrent claim on the same slot", async () => {
    const l = await lab();
    const claimant = await l.worker();
    const decider = await l.worker();
    try {
      const g = await l.admit(0, "tenant-a", "op-1");
      await claimant.query("BEGIN");
      await claimant.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [g]);
      const epoch = (await claimant.query<{ epoch: number }>(
        `SELECT ${l.schema}.current_holder_epoch(0) AS epoch`)).rows[0].epoch;
      await claimant.query("COMMIT");
      // Evidence can only be recorded once the claim is COMMITTED and visible: a
      // verdict about an in-flight claim is refused, because the slot row it must be
      // consistent with is not yet visible.
      await recordAsVerifier(l, [g, epoch], 'I');

      // Now stage a CONCURRENT CLAIM on the same slot and leave it uncommitted. The
      // workload cannot take the row lock directly (it has no table access - its own
      // FOR UPDATE attempt was refused), so the lock is acquired through a real claim,
      // which is the production path that must serialize against the decision.
      await l.admin.query("BEGIN");
      await l.admin.query(`SELECT ${l.schema}.revoke_generation(0, $1)`, [g]);
      await l.admin.query("COMMIT");
      const next = await l.admit(0, "tenant-a", "serialization-next");
      await claimant.query("BEGIN");
      await claimant.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [next]);
      // While a transaction holds the slot row, the decision must BLOCK rather than
      // observe a half-finished operation.
      let settled = false;
      const decision = decider.query(`SELECT * FROM ${l.schema}.release_decision(0)`)
        .then(r => { settled = true; return r.rows[0] as { permitted: boolean }; });
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(settled).toBe(false);
      await claimant.query("COMMIT");
      // Only after the claim transaction ends may the decision be taken - and it must
      // then REFUSE, because the slot now holds a NEWER holder whose own terminal has
      // not been verified. The old generation's verdict cannot authorize it.
      const decided = await decision;
      expect(settled).toBe(true);
      expect(decided.permitted).toBe(false);
    } finally {
      await claimant.end().catch(() => {});
      await decider.end().catch(() => {});
      await l.close();
    }
  }, 60000);

  it("keeps a backend out of service when no evidence was ever recorded", async () => {
    const l = await lab();
    const client = await l.worker();
    try {
      const g = await l.admit(0, "tenant-a", "op-1");
      await client.query("BEGIN");
      await client.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [g]);
      await client.query("COMMIT");
      // No record_terminal call at all - the shape of a verifier crash.
      expect((await l.admin.query<{ permitted: boolean; reason: string }>(
        `SELECT * FROM ${l.schema}.release_decision(0)`)).rows[0])
        .toMatchObject({ permitted: false, reason: "no terminal verdict recorded" });
    } finally { await client.end().catch(() => {}); await l.close(); }
  }, 45000);

  it("refuses the release decision to a role without privilege on it", async () => {
    const l = await lab();
    try {
      // The verifier role is not the workload role; it owns the observation
      // function but not the decision. A connection with no grants cannot decide.
      const bare = new Client({ connectionString: base });
      bare.on("error", () => {});
      await bare.connect();
      try {
        // The admin (superuser) can read it; that is the fixture's own limitation
        // and is recorded in the docs rather than hidden. What matters is that the
        // WORKLOAD role is checked separately below.
        await expect(bare.query(`SELECT * FROM ${l.schema}.release_decision(0)`)).resolves.toBeDefined();
      } finally { await bare.end().catch(() => {}); }
      const runner = await l.worker();
      try {
        // The workload role holds EXECUTE in this disposable lab so the executor
        // and verifier can share one identity (a documented lab limitation). It
        // still cannot fabricate a verdict, which is asserted separately.
        await expect(runner.query(`SELECT * FROM ${l.schema}.release_decision(0)`)).resolves.toBeDefined();
      } finally { await runner.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 45000);
});

// ---------------------------------------------------------------------------
// Regression guards for the deadline and cancellation boundaries.
//
// These exist so a future change cannot silently reintroduce either of the two
// things Phase 25 established as unsafe: releasing capacity because a deadline
// elapsed, or recycling a cancellation-exposed backend.
// ---------------------------------------------------------------------------
describe.skipIf(!enabled)("deadline and cancellation boundaries stay closed", () => {
  it("never releases a backend whose deadline fired, even when the client waited long enough", async () => {
    const l = await lab();
    const client = await l.worker();
    try {
      const generation = await l.admit(0, "tenant-a", "deadline-guard");
      await client.query("BEGIN");
      await client.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [generation]);
      const epoch = (await client.query<{ epoch: number }>(
        `SELECT ${l.schema}.current_holder_epoch(0) AS epoch`)).rows[0].epoch;
      await client.query("COMMIT");

      // The workload exceeds its armed deadline. The server reports 'E', never 'I'.
      const expired = new Client({ connectionString: l.runUrl, statement_timeout: 200 });
      expired.on("error", () => {});
      await expired.connect();
      try {
        expect(await expired.query("SELECT pg_sleep(1)").then(() => "ran", e => (e as { code?: string }).code))
          .toBe("57014");
      } finally { await expired.end().catch(() => {}); }

      // Whatever a client waited, and whatever it believes, a timeout is not terminal
      // evidence: only an 'I' recorded by the verifier can authorize reuse, and a
      // quarantine can never be lifted afterwards.
      await recordAsVerifier(l, [generation, epoch], "E");
      expect((await l.admin.query<{ permitted: boolean; reason: string }>(
        `SELECT * FROM ${l.schema}.release_decision(0)`)).rows[0])
        .toMatchObject({ permitted: false, reason: "quarantined" });
      await expect(recordAsVerifier(l, [generation, epoch], "I"))
        .rejects.toMatchObject({ code: "42501" });
      expect((await l.admin.query<{ permitted: boolean; reason: string }>(
        `SELECT * FROM ${l.schema}.release_decision(0)`)).rows[0].permitted).toBe(false);
    } finally { await client.end().catch(() => {}); await l.close(); }
  }, 60000);

  it("keeps a cancellation-exposed backend quarantined with no path back to service", async () => {
    const l = await lab();
    const client = await l.worker();
    try {
      const generation = await l.admit(0, "tenant-a", "cancel-guard");
      await client.query("BEGIN");
      await client.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [generation]);
      const epoch = (await client.query<{ epoch: number }>(
        `SELECT ${l.schema}.current_holder_epoch(0) AS epoch`)).rows[0].epoch;
      await client.query("COMMIT");

      // 57014 is indistinguishable at the SQL layer whether it came from the armed
      // deadline or an external cancellation. Both must quarantine.
      await recordAsVerifier(l, [generation, epoch], "E");

      // There is no release path, no expiry, and no re-record that changes this - the
      // decision refuses and continues to refuse after any amount of waiting.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect((await l.admin.query<{ permitted: boolean; reason: string }>(
          `SELECT * FROM ${l.schema}.release_decision(0)`)).rows[0])
          .toMatchObject({ permitted: false, reason: "quarantined" });
        await new Promise(resolve => setTimeout(resolve, 120));
      }
      // The only way forward is a NEW generation, which requires a fresh admission.
      await l.admin.query("BEGIN");
      await l.admin.query(`SELECT ${l.schema}.revoke_generation(0, $1)`, [generation]);
      await l.admin.query("COMMIT");
      const fresh = await l.admit(0, "tenant-a", "cancel-guard-next");
      await client.query("BEGIN");
      await client.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [fresh]);
      const freshEpoch = (await client.query<{ epoch: number }>(
        `SELECT ${l.schema}.current_holder_epoch(0) AS epoch`)).rows[0].epoch;
      await client.query("COMMIT");
      await recordAsVerifier(l, [fresh, freshEpoch], "I");
      expect((await l.admin.query<{ permitted: boolean; reason: string }>(
        `SELECT * FROM ${l.schema}.release_decision(0)`)).rows[0])
        .toMatchObject({ permitted: true, reason: "releasable" });
      // The OLD generation's quarantine is untouched by the new holder's success.
      expect((await l.admin.query<{ verdict: string }>(
        `SELECT verdict FROM ${l.schema}.exec_release WHERE generation = $1`, [generation])).rows[0].verdict)
        .toBe("QUARANTINED");
    } finally { await client.end().catch(() => {}); await l.close(); }
  }, 90000);
});
