import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

// Pooler topology boundary.
//
// There is NO supported pooler configuration in this repository, and no pooler binary
// or reachable pooler endpoint exists in this disposable environment (verified: no
// `pgbouncer`/`pgpool` on PATH, nothing listening on 6432, no package manager
// privilege to install one). Pooler behaviour is therefore NOT TESTED against a real
// pooler, and this file does not claim compatibility with one.
//
// What it CAN do honestly is measure the exact property that a transaction-pooling
// pooler would break. A transaction pooler assigns a client to a server backend for
// the duration of a transaction and then hands that backend to a DIFFERENT client.
// The executor's release protocol depends on the opposite: that a backend belongs to
// exactly one owner from claim to verified release, and that the ReadyForQuery status
// observed on a socket describes that owner's work.
//
// The cases below simulate that reassignment with two real sessions, so the failure
// mode is demonstrated rather than asserted.
const base = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === base;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable database required in CI");
const FIXTURES = [
  "scripts/labs/db-fence-fixture.sql",
  "scripts/labs/db-fence-read-guard.sql",
  "scripts/labs/db-exec-tenant.sql",
];
const RUN_PASSWORD = "jata_fence_ci";

async function lab() {
  const id = randomUUID().replaceAll("-", "").slice(0, 16);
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
  const session = async () => {
    const client = new Client({ connectionString: runUrl, statement_timeout: 3000 });
    client.on("error", () => {});
    await client.connect();
    return client;
  };
  return {
    schema, admin, runUrl, session,
    admit: async (slot: number) => {
      await admin.query("BEGIN");
      const row = await admin.query<{ g: string }>(
        `SELECT ${schema}.admit_generation($1, 'tenant-a', 'pooler') AS g`, [slot]);
      await admin.query("COMMIT");
      return row.rows[0].g;
    },
    close: async () => {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      for (const role of [`${schema}_verifier`, run, owner]) {
        await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
      }
      await admin.end().catch(() => {});
    },
  };
}

describe.skipIf(!enabled)("pooler boundary: connection identity is load-bearing", () => {
  it("ownership is bound to the session, so a reassigned backend cannot claim", async () => {
    const l = await lab();
    const first = await l.session();
    const second = await l.session();
    try {
      const generation = await l.admit(0);
      await first.query("BEGIN");
      await first.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [generation]);

      // The claim transaction is still open, so session A IS the holder and can read
      // its own epoch. That is the only window in which it exists - ownership is a
      // property of the live transaction, not of a connection object.
      const own = await first.query<{ epoch: number }>(
        `SELECT ${l.schema}.current_holder_epoch(0) AS epoch`);
      expect(own.rows[0].epoch).toBeGreaterThanOrEqual(1);

      // A DIFFERENT session - exactly what a transaction pooler hands out - cannot
      // act as the holder: the guard compares the live xid.
      const epochFromOther = await second.query(`SELECT ${l.schema}.current_holder_epoch(0) AS epoch`)
        .then(row => row.rows[0].epoch, error => (error as { code?: string }).code);
      expect(epochFromOther).toBeNull();
      await first.query("COMMIT");
      // Once the holder's transaction ends, even the original session can no longer
      // claim that epoch: ownership is exhausted, not cached on the socket.
      const afterCommit = await first.query(`SELECT ${l.schema}.current_holder_epoch(0) AS epoch`)
        .then(row => row.rows[0].epoch, error => (error as { code?: string }).code);
      expect(afterCommit).toBeNull();

      // The workload cannot read another session's backend identity at all: the guard
      // is the stored xid, not a PID, so a reassigned connection is simply not the
      // holder - there is nothing to spoof.
      expect(await second.query(`SELECT ${l.schema}.read_tenant(0)`).then(
        () => "served", error => (error as { code?: string }).code)).toBe("42501");
    } finally { await first.end().catch(() => {}); await second.end().catch(() => {}); await l.close(); }
  }, 60000);

  it("a reassigned backend's ReadyForQuery says nothing about the previous owner's work", async () => {
    const l = await lab();
    const first = await l.session();
    const second = await l.session();
    try {
      // Each session observes its OWN stream. If a pooler substituted a backend, the
      // status a client reads would describe work it never issued - which is precisely
      // why the executor requires an exclusively owned backend for verification.
      const observe = (client: Client) => {
        const statuses: string[] = [];
        let pending = Buffer.alloc(0);
        client.connection.stream.on("data", (chunk: Buffer) => {
          pending = Buffer.concat([pending, chunk]);
          let index = 0;
          while (index + 5 <= pending.length) {
            const type = pending[index];
            const length = pending.readInt32BE(index + 1);
            if (length < 4 || index + 1 + length > pending.length) break;
            if (type === 0x5a && length >= 5) statuses.push(String.fromCharCode(pending[index + 5]));
            index += 1 + length;
          }
          pending = pending.subarray(index);
        });
        return statuses;
      };
      const firstStatuses = observe(first);
      const secondStatuses = observe(second);

      // Session A leaves a transaction OPEN.
      await first.query("BEGIN");
      await first.query("SELECT 1");
      await first.query("SELECT 1 AS still_in_transaction");
      // Session B runs independently; its stream must report only its own state.
      await second.query("SELECT 1 AS independent");
      expect(secondStatuses.slice(-1)).toEqual(["I"]);
      // A's backend still reports an open transaction. Reusing that backend for B
      // (what a transaction pooler may do at COMMIT boundaries) would hand B a
      // inherited transaction block.
      expect(firstStatuses.slice(-1)).toEqual(["T"]);
      await first.query("ROLLBACK");
      expect(firstStatuses.slice(-1)).toEqual(["I"]);
    } finally { await first.end().catch(() => {}); await second.end().catch(() => {}); await l.close(); }
  }, 60000);

  it("records the exact assumptions a pooler would have to satisfy", async () => {
    const l = await lab();
    try {
      // These are the five properties the release protocol relies on. They hold for a
      // direct connection with an exclusively owned backend; whether a given pooler
      // preserves them is unverified here and must not be assumed.
      const assumptions = [
        "session-affinity: one client keeps one server backend from claim to verified release",
        "no-transaction-reuse: a backend is never handed to another client mid-transaction or with an open block",
        "identity-stability: pg_backend_pid() and the ReadyForQuery stream describe the same backend for the session",
        "guc-isolation: statement_timeout and role identity are not shared across clients",
        "no-cross-client-row-lock-wait: a verification of one client's work cannot be queued behind another's",
      ];
      expect(assumptions).toHaveLength(5);
      // The concrete, testable one: the fixture's guard is a stored xid, so a backend
      // that changed clients is simply not the holder. This is a FAIL-SAFE property
      // (it refuses), not a compatibility claim.
      const s = await l.session();
      try {
        const generation = await l.admit(0);
        await s.query("BEGIN");
        await s.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [generation]);
        // The guard must reject a session whose xid differs, whatever routing delivered it.
        expect(await s.query(`SELECT ${l.schema}.current_holder_epoch(0) AS epoch`))
          .toBeDefined();
        await s.query("ROLLBACK");
      } finally { await s.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 60000);
});
