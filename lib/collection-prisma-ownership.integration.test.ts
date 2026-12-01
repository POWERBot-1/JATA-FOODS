import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client, Pool, type PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";

// Lab only. No production pool, adapter, schema or configuration changes.
const disposable = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === disposable;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable collection database required in CI");
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) { if (await check()) return true; await delay(25); }
  return check();
}

describe.skipIf(!enabled)("Prisma transaction ownership experiment on disposable direct PostgreSQL", () => {
  it("can switch backend between unpinned Prisma statements in one read", async () => {
    const pool = new Pool({ connectionString: disposable, max: 2, connectionTimeoutMillis: 3500, statement_timeout: 6500 });
    const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    let held: PoolClient | undefined;
    try {
      const first = (await prisma.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      held = await pool.connect();
      expect((await held.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid).toBe(first);
      const second = (await prisma.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      expect(second).not.toBe(first);
    } finally { held?.release(); await prisma.$disconnect(); await pool.end(); }
  }, 10000);

  it("pins a checked-out connection for a transaction but returns it before independent verification", async () => {
    // One worker connection and one independent observer, both on the exact
    // disposable database. The external pool is owned and closed by this test.
    const pool = new Pool({ connectionString: disposable, max: 1, connectionTimeoutMillis: 3500, statement_timeout: 6500 });
    const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    const observer = new Client({ connectionString: disposable });
    let releases = 0;
    pool.on("release", () => { releases++; });
    await observer.connect();
    const marker = `pin_${randomUUID().replaceAll("-", "")}`;
    let pid = 0;
    const tx = prisma.$transaction(async database => {
      pid = (await database.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      // Exercise an actual generated Prisma model as well as raw statements.
      await database.product.findMany({ take: 1, select: { id: true } });
      await database.$executeRawUnsafe(`SELECT pg_sleep(1.2) /* ${marker} */`);
      return (await database.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
    }, { timeout: 8000 });
    tx.catch(() => {});
    let queued: Promise<void> | undefined;
    try {
      const active = async () => (await observer.query(
        "SELECT pid FROM pg_stat_activity WHERE pid=$1 AND state='active' AND query LIKE $2", [pid, `%${marker}%`],
      )).rows.length === 1;
      expect(await until(active)).toBe(true);
      let acquired = false;
      let reusedPid = 0;
      queued = pool.connect().then(async client => {
        acquired = true;
        try { reusedPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid; }
        finally { client.release(); }
      });
      queued.catch(() => {});
      await delay(150);
      expect(acquired).toBe(false);
      expect(releases).toBe(0);
      expect(await tx).toBe(pid);
      await queued;
      expect(acquired).toBe(true);
      expect(reusedPid).toBe(pid);
      expect(releases).toBeGreaterThanOrEqual(2); // adapter release, then queued client release
      // Observer check happens only now: the adapter already released and the
      // same backend was reused. It cannot establish a fenced terminal boundary.
      expect(await active()).toBe(false);
    } finally {
      await Promise.allSettled([tx, ...(queued ? [queued] : [])]);
      await prisma.$disconnect(); await pool.end(); await observer.end();
    }
  }, 15000);

  it("returns the transaction connection after a server cancellation before any independent verification", async () => {
    const pool = new Pool({ connectionString: disposable, max: 1, connectionTimeoutMillis: 3500, statement_timeout: 6500 });
    const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    const observer = new Client({ connectionString: disposable });
    let releases = 0;
    pool.on("release", () => { releases++; });
    await observer.connect();
    const marker = `cancelpin_${randomUUID().replaceAll("-", "")}`;
    let pid = 0;
    const tx = prisma.$transaction(async database => {
      pid = (await database.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      await database.$executeRawUnsafe(`SELECT pg_sleep(5) /* ${marker} */`);
    }, { timeout: 8000 }).catch(error => error);
    try {
      const active = async () => (await observer.query(
        "SELECT pid FROM pg_stat_activity WHERE pid=$1 AND state='active' AND query LIKE $2", [pid, `%${marker}%`],
      )).rows.length === 1;
      expect(await until(active)).toBe(true);
      const result = await observer.query<{ sent: boolean }>("SELECT pg_cancel_backend($1) AS sent", [pid]);
      expect(result.rows[0].sent).toBe(true); // dispatch alone is not termination
      expect(String(await tx)).toMatch(/canceling statement due to user request/i);
      expect(releases).toBeGreaterThan(0);
      expect(await until(async () => !(await active()))).toBe(true);
    } finally { await tx; await prisma.$disconnect(); await pool.end(); await observer.end(); }
  }, 15000);
});
