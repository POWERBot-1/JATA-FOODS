import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";

// Disposable-lab compatibility probe for the transaction-scoped fence.
//
// The question is narrow: using only documented Prisma 7 APIs and the installed
// @prisma/adapter-pg, can a caller keep the claim's transaction open across a
// generated model read plus an application-side step, and can that claim ever
// be split across two connections? A negative result is a compatibility
// BLOCKED finding, not a fence failure.
const base = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === base;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable database required in CI");
const FIXTURE = "scripts/labs/db-fence-fixture.sql";
const HARDENING = "scripts/labs/db-fence-read-guard.sql";
const RUN_PASSWORD = "jata_fence_ci";
const uid = () => randomUUID().replaceAll("-", "").slice(0, 16);
const generation = () => randomUUID().replaceAll("-", "");
// Prisma wraps raw-SQL failures as PrismaClientKnownRequestError P2010 and the
// adapter nests the real PostgreSQL SQLSTATE at
// meta.driverAdapterError.cause.code. Application code that must distinguish
// "authorization refused" from "no rows" has to unwrap that - a documented
// integration requirement, not an optional detail.
type PrismaFailure = {
  code?: string;
  meta?: { code?: string; driverAdapterError?: { cause?: { code?: string } } };
};
const sqlstate = (error: unknown) => {
  const failure = error as PrismaFailure;
  return failure?.meta?.driverAdapterError?.cause?.code ?? failure?.meta?.code ?? failure?.code ?? String(error);
};

describe.skipIf(!enabled)("fence compatibility with the installed Prisma adapter", () => {
  it("runs the claim, a guarded model read and an application step inside one pinned interactive transaction", async () => {
    const id = uid();
    const schema = `jata_fence_${id}`, owner = `jata_fence_own_${id}`, run = `jata_fence_rt_${id}`;
    const admin = new Client({ connectionString: base });
    await admin.connect();
    const render = (sql: string) => sql.replaceAll("{{schema}}", schema).replaceAll("{{owner}}", owner).replaceAll("{{run}}", run);
    await admin.query(render(await readFile(FIXTURE, "utf8")));
    // The hardened surface is what a real deployment would have to read through:
    // the workload role has no direct table privilege at all.
    await admin.query(render(await readFile(HARDENING, "utf8")));
    const g = generation();
    await admin.query("BEGIN"); await admin.query(`SELECT ${schema}.admit(0, $1)`, [g]); await admin.query("COMMIT");
    // The fence objects live in a separate schema; a minimal Prisma model view
    // is exposed through a view in public so the generated client can read it.
    // A role-level default (not a client session setting) is applied here so
    // that the isolation experiment is server-enforced for every connection the
    // adapter opens.
    await admin.query(`ALTER ROLE ${run} SET default_transaction_isolation = 'serializable'`);
    // A view is NOT a safe model surface in a hardened deployment: reading it
    // directly as the workload role now fails at the privilege layer. The only
    // permitted read path is the controlled function.
    expect(await admin.query(`CREATE VIEW public.fence_secret_${id} AS SELECT slot, id, value FROM ${schema}.secret_value`).then(() => "created")).toBe("created");
    await admin.query(`GRANT SELECT ON public.fence_secret_${id} TO ${run}`);
    // Deny it, exactly as the hardening would: the surface is the function.
    await admin.query(`REVOKE ALL ON public.fence_secret_${id} FROM ${run}`);
    const runUrl = `postgresql://${run}:${RUN_PASSWORD}@127.0.0.1:5432/jata_foods_ci?schema=public`;
    // Documented-ish boundary only: the documented Prisma entry points are
    // $transaction / $queryRaw. Passing an external PrismaPg adapter built from
    // the same connection string is documented configuration, not a hook.
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: runUrl, max: 1, connectionTimeoutMillis: 2000, statement_timeout: 6500 }) });
    try {
      const result = await prisma.$transaction(async (tx) => {
        // Claim and identity run first, on whatever connection the adapter gave.
        await tx.$executeRawUnsafe(`SELECT ${schema}.claim(0, $1)`, g);
        const identity = await tx.$queryRawUnsafe<{ pid: number; xid: string; iso: string }[]>(
          "SELECT pg_backend_pid()::int AS pid, pg_current_xact_id()::text AS xid, current_setting('transaction_isolation') AS iso",
        );
        // The only permitted read/write surface is the controlled functions; the
        // workload role has no direct table privilege any more.
        await tx.$executeRawUnsafe(`SELECT ${schema}.write_secret(0, 2, 'prisma')`);
        const rows = await tx.$queryRawUnsafe<{ id: number; value: string }[]>(`SELECT id, value FROM ${schema}.read_secret(0)`);
        const second = await tx.$queryRawUnsafe<{ pid: number }[]>("SELECT pg_backend_pid()::int AS pid");
        return { identity: identity[0], rows, second: second[0].pid };
      });
      // One backend, one transaction: the adapter pins while the callback runs.
      expect(result.identity.pid).toBe(result.second);
      expect(result.identity.xid).toMatch(/^\d+$/);
      // The adapter does not silently downgrade the server-side default: it runs
      // the interactive transaction at the role's serializable isolation.
      expect(result.identity.iso).toBe("serializable");
      expect(result.rows).toEqual([{ id: 2, value: "prisma" }]);

      // DECISIVE LIMITATION: a generated model read cannot be routed through the
      // claim. Prisma's model API emits its own static SQL against a table; it
      // cannot call read_secret(), and this fixture has no generated model for
      // the lab schema. What the adapter CAN do is run the claim, the model call
      // and the terminal step on one pinned backend - so the open question is
      // whether an adapter-owned pool checkout ever escapes the claim.
      // The workload role cannot even enumerate the schema: catalog visibility
      // follows privileges. That is expected, not a regression.
      const tables = await prisma.$queryRawUnsafe<{ table_name: string }[]>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = $1`, [schema]);
      expect(tables.map(row => row.table_name)).not.toContain("secret_value");
      const modelDenied = await prisma.$queryRawUnsafe<{ id: number }[]>(`SELECT id FROM ${schema}.secret_value WHERE slot = 0`)
        .then(() => "read", error => sqlstate(error));
      expect(modelDenied).toBe("42501");

      // Does a query issued OUTSIDE the interactive callback but while it is
      // still open escape the claim? This is the adapter-pool question the
      // directive asks about: a checkout that bypasses the claim would run on a
      // different backend with no authorization.
      const g2 = generation();
      await admin.query("BEGIN"); await admin.query(`SELECT ${schema}.admit(1, $1)`, [g2]); await admin.query("COMMIT");
      const escaped = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT ${schema}.claim(1, $1)`, g2);
        const inside = await tx.$queryRawUnsafe<{ v: string }[]>(`SELECT value AS v FROM ${schema}.read_secret(1)`);
        // Deliberate side channel: the outer client, not the transaction handle.
        const outside = await prisma.$queryRawUnsafe<{ v: string }[]>(`SELECT value AS v FROM ${schema}.read_secret(1)`)
          .then(rows => ({ rows: rows.length }), error => ({ code: sqlstate(error) }));
        const backend = await tx.$queryRawUnsafe<{ pid: number }[]>("SELECT pg_backend_pid()::int AS pid");
        return { inside: inside.length, outside, holdingBackend: backend[0].pid };
      });
      // With the adapter pool limited to one connection the outer query simply
      // cannot get a backend and times out. That is a pool-size accident, not an
      // authorization guarantee, so the real question is a realistic pool size.
      expect(escaped.outside).toMatchObject({ code: expect.stringContaining("timeout") });
      expect(escaped.inside).toBe(0);
      // After the callback returns the adapter has released the connection and
      // the transaction is committed: the stamp is spent and the capacity is
      // not retained by the application. A separate observer cannot verify the
      // live claim at all (its UPDATE is uncommitted).
      const after = await admin.query(`SELECT state, generation, holder_xid::text AS hx FROM ${schema}.slot WHERE slot = 0`);
      expect(after.rows[0]).toMatchObject({ state: "ACTIVE", generation: g });
      // Outside the transaction the adapter hands back a pooled connection.
      // Under the hardened surface there is no direct table privilege, so the
      // old "silent zero rows" outcome is now an explicit privilege error.
      const outside = await prisma.$queryRawUnsafe<{ v: string }[]>(`SELECT value AS v FROM ${schema}.secret_value WHERE slot = 0`)
        .then(() => "read", error => sqlstate(error));
      expect(outside).toBe("42501");
      // A blind unclaimed UPDATE is NOT detectable by isolation level: even
      // with the role's serializable default it simply matches no rows and
      // "succeeds". RLS, serializable and triggers all need a row to reason
      // about; PostgreSQL offers no BEFORE-STATEMENT generation guard for a
      // table the run role can write. Database enforcement therefore relies on
      // protections around the guarded table and on refusing stale authorised
      // writes, not on catching every bare statement first.
      const level = await prisma.$queryRawUnsafe<{ default_transaction_isolation: string }[]>("SHOW default_transaction_isolation");
      expect(level[0].default_transaction_isolation).toBe("serializable");
      // A blind unclaimed write is now a privilege error rather than a silent
      // zero-row "success", because the role cannot touch the table at all.
      const writeOutside = await prisma.$executeRawUnsafe(`UPDATE ${schema}.secret_value SET value = 'stale' WHERE slot = 0`)
        .then(() => "wrote", error => sqlstate(error));
      expect(writeOutside).toBe("42501");
      // Even inside a multi-statement interactive transaction without a claim,
      // the controlled write is explicitly refused - no blind success.
      const multiStep = await prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRawUnsafe<{ id: number }[]>(`SELECT * FROM ${schema}.read_secret(0)`);
        await tx.$executeRawUnsafe(`SELECT ${schema}.write_secret(0, 3, 'blind')`);
        return rows.length;
      }).then(value => `wrote:${value}`, error => sqlstate(error));
      expect(multiStep).toBe("42501");
      // A realistic pool (8, matching the application's collection bound) CAN
      // hand a second backend to code that runs while the interactive
      // transaction is open. Under the hardened surface that second backend has
      // no claim, so it is refused - the fence holds, but only because the
      // database refuses, not because the adapter contained the work.
      const wide = new PrismaClient({ adapter: new PrismaPg({ connectionString: runUrl, max: 8, connectionTimeoutMillis: 2000 }) });
      try {
        const g3 = generation();
        await admin.query("BEGIN"); await admin.query(`SELECT ${schema}.admit(3, $1)`, [g3]); await admin.query("COMMIT");
        const widened = await wide.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SELECT ${schema}.claim(3, $1)`, g3);
          const claimedBackend = (await tx.$queryRawUnsafe<{ pid: number }[]>("SELECT pg_backend_pid()::int AS pid"))[0].pid;
          const escapedRead = await wide.$queryRawUnsafe<{ v: string }[]>(`SELECT value AS v FROM ${schema}.read_secret(3)`)
            .then(rows => ({ rows: rows.length }), error => ({ code: sqlstate(error) }));
          const otherBackend = await wide.$queryRawUnsafe<{ pid: number }[]>("SELECT pg_backend_pid()::int AS pid");
          return { claimedBackend, escapedRead, otherBackend: otherBackend[0].pid };
        });
        // The second checkout is a different backend with no authorization.
        expect(widened.otherBackend).not.toBe(widened.claimedBackend);
        expect(widened.escapedRead).toMatchObject({ code: "42501" });
      } finally {
        await wide.$disconnect().catch(() => {});
      }

      // A direct-pg second connection is a different transaction: no re-claim.
      const other = new Client({ connectionString: `postgresql://${run}:${RUN_PASSWORD}@127.0.0.1:5432/jata_foods_ci` });
      await other.connect();
      await other.query("BEGIN");
      expect(await other.query(`SELECT ${schema}.claim(0, $1)`, [g]).then(() => "ok", error => (error as { code?: string }).code)).toBe("42501");
      await other.query("ROLLBACK");
      await other.end();
    } finally {
      await prisma.$disconnect().catch(() => {});
      await admin.query(`DROP VIEW IF EXISTS public.fence_secret_${id}`).catch(() => {});
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${run}`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${owner}`).catch(() => {});
      await admin.end().catch(() => {});
    }
  }, 45000);
});
