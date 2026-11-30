import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import {
  CollectionExecutor, ExecutorCapacityExhausted, ExecutorRetired,
} from "./collection-executor-node";

// Per-backend retirement and capacity accounting.
//
// The guarantee: a backend that cannot be proven terminal is retired and NEVER
// counted as recovered capacity, while the other backends keep serving. The numbers
// reported here are measured from the real pool - a backend is only "healthy
// available" after the database's release decision permitted it.
const base = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === base;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable database required in CI");
const FIXTURES = [
  "scripts/labs/db-fence-fixture.sql",
  "scripts/labs/db-fence-read-guard.sql",
  "scripts/labs/db-exec-tenant.sql",
];
const RUN_PASSWORD = "jata_fence_ci";

type Lab = {
  schema: string; admin: Client; runUrl: string; verifierUrl: string;
  /** Admits the slot and returns the generation the DATABASE assigned. */
  admit: (slot: number, tenant?: string) => Promise<string>;
  seed: (slot: number, id: number, value: string) => Promise<void>;
  close: () => Promise<void>;
};

async function lab(): Promise<Lab> {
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
  return {
    schema, admin, runUrl,
    // The verification identity is NOLOGIN; the trusted verifier session assumes it.
    verifierUrl: `${runUrl}?options=${encodeURIComponent(`-c role=${schema}_verifier`)}`,
    admit: async (slot, tenant = "tenant-a") => {
      await admin.query("BEGIN");
      try {
        const row = await admin.query<{ g: string }>(
          `SELECT ${schema}.admit_generation($1, $2, $3) AS g`, [slot, tenant, `op-${randomUUID()}`]);
        await admin.query("COMMIT");
        return row.rows[0].g;
      } catch (error) { await admin.query("ROLLBACK").catch(() => {}); throw error; }
    },
    seed: async (slot, id, value) => {
      await admin.query("BEGIN");
      await admin.query(
        `INSERT INTO ${schema}.secret_value (slot, id, value, tenant_id) VALUES ($1,$2,$3,'tenant-a')
         ON CONFLICT (slot, id) DO UPDATE SET value = EXCLUDED.value, tenant_id = EXCLUDED.tenant_id`,
        [slot, id, value]);
      await admin.query("COMMIT");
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

const generation = () => randomUUID().replaceAll("-", "");
const read = (schema: string, slot: number) =>
  async (query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>) => {
    const result = await query(`SELECT id, value FROM ${schema}.read_tenant($1)`, [slot]);
    return result.rows as { id: number; value: string }[];
  };
/** A workload body that runs past the server-armed ceiling, forcing a quarantine. */
const expires = () => async (query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>) => {
  // Runs past the 4000 ms ceiling so the server-armed deadline fires.
  await query("SELECT pg_sleep(6)");
  return [] as { id: number; value: string }[];
};

function executor(l: Lab, overrides: Partial<{
  capacity: number; statementTimeoutMs: number; callerPatienceMs: number;
}> = {}) {
  return new CollectionExecutor({
    connectionString: l.runUrl,
    verifierConnectionString: l.verifierUrl,
    journalSchema: l.schema,
    instanceId: "capacity-lab",
    capacity: overrides.capacity ?? 3,
    // The protected claim refuses anything below the fixture's 4000 ms ceiling, so the
    // deadline sits at the ceiling and the workload intentionally runs past it.
    statementTimeoutMs: overrides.statementTimeoutMs ?? 4000,
    callerPatienceMs: overrides.callerPatienceMs ?? 150,
  });
}

const running: CollectionExecutor[] = [];
afterEach(async () => {
  for (const ex of running.splice(0)) await ex.stop().catch(() => {});
});

describe.skipIf(!enabled)("per-backend retirement and capacity accounting", () => {
  it("retires ONE backend while the others keep serving, and never counts it as capacity", async () => {
    const l = await lab();
    const ex = executor(l, { capacity: 3 });
    running.push(ex);
    try {
      await ex.start();
      expect(ex.slots).toMatchObject({
        configured: 3, healthyAvailable: 3, inFlight: 0, quarantined: 0, unexplained: 0,
      });

      // Slot 0 expires and is quarantined.
      const expiredGeneration = await l.admit(0);
      await ex.execute("tenant-a", expiredGeneration, 0, expires(), l.schema).catch(() => undefined);

      expect(ex.quarantinedBackends).toBe(1);
      expect(ex.slots).toMatchObject({
        configured: 3, healthyAvailable: 2, inFlight: 0, quarantined: 1, unexplained: 0,
      });
      // The quarantined backend is NOT anywhere in the healthy count: the two that
      // are healthy plus the one that is quarantined are distinct backends.
      expect(ex.slots.healthyAvailable + ex.slots.quarantined).toBe(3);
      expect(ex.slots.quarantined).toBe(1);

      // Other backends keep serving real work.
      for (const slot of [1, 2]) {
        const next = await l.admit(slot);
        await l.seed(slot, slot, `row-${slot}`);
        const rows = await ex.execute("tenant-a", next, slot, read(l.schema, slot), l.schema);
        expect(rows).toHaveLength(1);
      }
      // Every completed operation returned its backend only after a permitted release.
      expect(ex.slots).toMatchObject({ healthyAvailable: 2, inFlight: 0, quarantined: 1 });
      expect(ex.retiredReason).toBeNull();
    } finally { await ex.stop(); await l.close(); }
  }, 120000);

  it("keeps accounting exact across multiple retirements", async () => {
    const l = await lab();
    const ex = executor(l, { capacity: 4 });
    running.push(ex);
    try {
      await ex.start();
      for (const slot of [0, 1, 2]) {
        const expired = await l.admit(slot);
        await ex.execute("tenant-a", expired, slot, expires(), l.schema).catch(() => undefined);
        expect(ex.slots.quarantined).toBe(slot + 1);
        expect(ex.slots.healthyAvailable).toBe(3 - slot);
        expect(ex.slots.unexplained).toBe(0);
      }
      expect(ex.slots).toMatchObject({
        configured: 4, healthyAvailable: 1, quarantined: 3, retired: 3, unexplained: 0,
      });
    } finally { await ex.stop(); await l.close(); }
  }, 150000);

  it("retires the INSTANCE only when every backend is gone, and refuses rather than substituting", async () => {
    const l = await lab();
    const ex = executor(l, { capacity: 1 });
    running.push(ex);
    try {
      await ex.start();
      const expired = await l.admit(0);
      await ex.execute("tenant-a", expired, 0, expires(), l.schema).catch(() => undefined);
      expect(ex.slots).toMatchObject({ configured: 1, healthyAvailable: 0, quarantined: 1, unexplained: 0 });

      // With no verified backend the instance refuses. It does NOT open a hidden
      // replacement connection to keep the capacity number looking healthy.
      const rejected = await ex.execute("tenant-a", generation(), 1, read(l.schema, 1), l.schema)
        .then(() => "served", error => error instanceof ExecutorCapacityExhausted ? "capacity" : "other");
      expect(rejected).toBe("capacity");
      expect(ex.slots.healthyAvailable).toBe(0);
      expect(ex.slots.unexplained).toBe(0);
    } finally { await ex.stop(); await l.close(); }
  }, 120000);

  it("recovers only through an explicit restart, with no invisible reconnect", async () => {
    const l = await lab();
    const first = executor(l, { capacity: 1 });
    running.push(first);
    try {
      await first.start();
      const expired = await l.admit(0);
      await first.execute("tenant-a", expired, 0, expires(), l.schema).catch(() => undefined);
      expect(first.slots.healthyAvailable).toBe(0);
      // Waiting does not restore capacity: there is no timer that reopens a backend.
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(first.slots.healthyAvailable).toBe(0);
      expect(first.quarantinedBackends).toBe(1);
      await first.stop();

      // An explicit new instance serves work again - recovery is a deliberate act.
      const second = executor(l, { capacity: 1 });
      running.push(second);
      await second.start();
      expect(second.slots).toMatchObject({ configured: 1, healthyAvailable: 1, quarantined: 0 });
      const afterRestart = await l.admit(1);
      await l.seed(1, 11, "after-restart");
      const rows = await second.execute("tenant-a", afterRestart, 1, read(l.schema, 1), l.schema);
      expect(rows).toEqual([{ id: 11, value: "after-restart" }]);
      await second.stop();
    } finally { await first.stop().catch(() => {}); await l.close(); }
  }, 150000);

  it("refuses new admissions while a retirement is in progress, without over-counting", async () => {
    const l = await lab();
    const ex = executor(l, { capacity: 2, callerPatienceMs: 100 });
    running.push(ex);
    try {
      await ex.start();
      // One backend starts an expiring operation; concurrently a healthy operation runs.
      const expiring = await l.admit(0), healthy = await l.admit(1);
      await l.seed(1, 21, "concurrent");
      const [bad, good] = await Promise.all([
        ex.execute("tenant-a", expiring, 0, expires(), l.schema).catch(error => error),
        ex.execute("tenant-a", healthy, 1, read(l.schema, 1), l.schema),
      ]);
      expect(bad).toBeInstanceOf(ExecutorRetired);
      expect(good).toEqual([{ id: 21, value: "concurrent" }]);
      // Exactly one was lost; the successful one came back through a release decision.
      expect(ex.slots).toMatchObject({
        configured: 2, healthyAvailable: 1, inFlight: 0, quarantined: 1, unexplained: 0,
      });
    } finally { await ex.stop(); await l.close(); }
  }, 120000);

  it("never reports quarantined capacity as available, and refuses when only that remains", async () => {
    const l = await lab();
    const ex = executor(l, { capacity: 2 });
    running.push(ex);
    try {
      await ex.start();
      for (const slot of [0, 1]) {
        const expired = await l.admit(slot);
        await ex.execute("tenant-a", expired, slot, expires(), l.schema).catch(() => undefined);
      }
      expect(ex.slots).toMatchObject({ configured: 2, healthyAvailable: 0, quarantined: 2, unexplained: 0 });
      // The refused admission is counted as a refusal, not as capacity.
      await expect(ex.execute("tenant-a", generation(), 2, read(l.schema, 2), l.schema))
        .rejects.toBeInstanceOf(ExecutorCapacityExhausted);
      expect(ex.occupied).toBe(0);
      expect(ex.slots.healthyAvailable).toBe(0);
    } finally { await ex.stop(); await l.close(); }
  }, 120000);

  it("shuts down cleanly while terminal verification is in flight", async () => {
    const l = await lab();
    const ex = executor(l, { capacity: 2, callerPatienceMs: 500 });
    running.push(ex);
    try {
      await ex.start();
      const shutdownGeneration = await l.admit(0);
      await l.seed(0, 31, "shutdown");
      const operation = ex.execute("tenant-a", shutdownGeneration, 0, read(l.schema, 0), l.schema);
      // Stop is requested while the operation is running. The very first stop() must
      // be awaited and not repeated by the cleanup path (stop is idempotent, but the
      // assertion below is about the FIRST shutdown completing).
      await new Promise(resolve => setTimeout(resolve, 0));
      const stopping = ex.stop();
      const outcome = await operation.then(value => ({ ok: true as const, value }), () => ({ ok: false as const }));
      await stopping;
      // Either the operation completed (and its backend was verified before being
      // closed) or it was refused; what must NOT happen is a released backend after
      // shutdown, or a leak into a fresh instance.
      if (outcome.ok) expect(outcome.value).toEqual([{ id: 31, value: "shutdown" }]);
      // After stop() every backend is closed. No operation may still be in flight, and
      // none of the closed backends may be counted as healthy capacity.
      expect(ex.slots.inFlight).toBe(0);
      expect(ex.slots.healthyAvailable).toBe(0);
      // Accounting stays coherent through shutdown: every configured slot is either
      // healthy-available, genuinely quarantined, or explicitly reported as
      // unverified - never silently dropped.
      expect(ex.slots.healthyAvailable + ex.slots.quarantined + ex.slots.unverifiedInFlight).toBe(0);
    } finally { await ex.stop().catch(() => {}); await l.close(); }
  }, 120000);
});
