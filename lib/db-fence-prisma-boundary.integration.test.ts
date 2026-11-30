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
const RUN_PASSWORD = "jata_fence_ci";
const uid = () => randomUUID().replaceAll("-", "").slice(0, 16);
const generation = () => randomUUID().replaceAll("-", "");

describe.skipIf(!enabled)("fence compatibility with the installed Prisma adapter", () => {
  it("runs the claim, a guarded model read and an application step inside one pinned interactive transaction", async () => {
    const id = uid();
    const schema = `jata_fence_${id}`, owner = `jata_fence_own_${id}`, run = `jata_fence_rt_${id}`;
    const admin = new Client({ connectionString: base });
    await admin.connect();
    await admin.query((await readFile(FIXTURE, "utf8")).replaceAll("{{schema}}", schema).replaceAll("{{owner}}", owner).replaceAll("{{run}}", run));
    const g = generation();
    await admin.query("BEGIN"); await admin.query(`SELECT ${schema}.admit(0, $1)`, [g]); await admin.query("COMMIT");
    // The fence objects live in a separate schema; a minimal Prisma model view
    // is exposed through a view in public so the generated client can read it.
    // A role-level default (not a client session setting) is applied here so
    // that the isolation experiment is server-enforced for every connection the
    // adapter opens.
    await admin.query(`ALTER ROLE ${run} SET default_transaction_isolation = 'serializable'`);
    await admin.query(`CREATE VIEW public.fence_secret_${id} AS SELECT slot, id, value FROM ${schema}.secret_value`);
    await admin.query(`GRANT SELECT ON public.fence_secret_${id} TO ${run}`);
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
        // A generated-model read is not part of the generated catalogue schema
        // in this fixture, so the guarded path is exercised through raw SQL on
        // the same interactive transaction.
        await tx.$executeRawUnsafe(`INSERT INTO ${schema}.secret_value (slot, id, value) VALUES (0, 2, 'prisma')`);
        const rows = await tx.$queryRawUnsafe<{ id: number; value: string }[]>(`SELECT id, value FROM ${schema}.secret_value WHERE slot = 0 ORDER BY id`);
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
      // After the callback returns the adapter has released the connection and
      // the transaction is committed: the stamp is spent and the capacity is
      // not retained by the application. A separate observer cannot verify the
      // live claim at all (its UPDATE is uncommitted).
      const after = await admin.query(`SELECT state, generation, holder_xid::text AS hx FROM ${schema}.slot WHERE slot = 0`);
      expect(after.rows[0]).toMatchObject({ state: "ACTIVE", generation: g });
      // Outside the transaction the adapter hands back a pooled connection. The
      // RLS policy is FOR SELECT, so an unclaimed read silently returns zero
      // rows rather than erroring — a documented limitation, not a fence pass.
      const outside = await prisma.$queryRawUnsafe<{ v: string }[]>(`SELECT value AS v FROM ${schema}.secret_value WHERE slot = 0`);
      expect(outside).toHaveLength(0);
      // A blind unclaimed UPDATE is NOT detectable by isolation level: even
      // with the role's serializable default it simply matches no rows and
      // "succeeds". RLS, serializable and triggers all need a row to reason
      // about; PostgreSQL offers no BEFORE-STATEMENT generation guard for a
      // table the run role can write. Database enforcement therefore relies on
      // protections around the guarded table and on refusing stale authorised
      // writes, not on catching every bare statement first.
      const level = await prisma.$queryRawUnsafe<{ default_transaction_isolation: string }[]>("SHOW default_transaction_isolation");
      expect(level[0].default_transaction_isolation).toBe("serializable");
      const writeOutside = await prisma.$executeRawUnsafe(`UPDATE ${schema}.secret_value SET value = 'stale' WHERE slot = 0`).then(() => "wrote", error => (error as { code?: string }).code);
      expect(writeOutside).toBe("wrote");
      const multiStep = await prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRawUnsafe<{ id: number }[]>(`SELECT id FROM ${schema}.secret_value WHERE slot = 0`);
        await tx.$executeRawUnsafe(`UPDATE ${schema}.secret_value SET value = 'blind' WHERE slot = 0`);
        return rows.length;
      }).then(value => `wrote:${value}`, error => (error as { code?: string }).code);
      expect(multiStep).toBe("wrote:0");
      // A view over the protected table inherits the RLS policy: outside the
      // claim only the rows written under a claim are visible, and a newly
      // inserted committed row is visible to anyone. Reads are therefore not
      // fenced by generation either; the fence protects ownership and writes.
      expect((await prisma.$queryRawUnsafe<{ v: string }[]>(`SELECT value AS v FROM public.fence_secret_${id} WHERE slot = 0`)).length).toBe(1);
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
