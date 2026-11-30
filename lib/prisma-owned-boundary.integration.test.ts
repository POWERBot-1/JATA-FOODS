import { createServer } from "node:http";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { OwnedAdapterBusy, OwnedAdapterLab } from "../scripts/labs/prisma-owned-boundary";

const url = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === url;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable collection database required in CI");
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn: () => Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await delay(20); }
  return fn();
}
async function observer() { const db = new Client({ connectionString: url }); await db.connect(); return db; }
async function active(db: Client, identity: { pid: number; generation: string; backendStart: string }) {
  return (await db.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND backend_start::text=$2 AND state='active' AND query LIKE $3", [identity.pid, identity.backendStart, `%jata_owned_${identity.generation}%`])).rowCount === 1;
}

describe.skipIf(!enabled)("disposable ownership-preserving Prisma adapter experiment", () => {
  it("retains two actual Prisma transaction connections until an independent marked barrier and explicit release", async () => {
    const lab = await OwnedAdapterLab.create(); const db = await observer();
    try {
      const [one, two] = await Promise.all([lab.acquire(), lab.acquire()]);
      expect(one.identity.pid).not.toBe(two.identity.pid);
      const workOne = one.run(0.7), workTwo = two.run(0.7);
      expect(await until(async () => (await active(db, one.identity)) && (await active(db, two.identity)))).toBe(true);
      await expect(lab.acquire()).rejects.toBeInstanceOf(OwnedAdapterBusy);
      expect(lab.diagnostics()).toMatchObject({ occupied: 2, workers: 2, idleWorkers: 0, waiting: 0 });
      expect(one.virtualReleases).toBe(0);
      expect(one.release(one.identity.generation)).toBe(false);
      expect(await one.verify(one.identity.generation)).toBe(false);
      expect(await Promise.all([workOne, workTwo])).toEqual([true, true]);
      expect(one.virtualReleases).toBe(1); // adapter returned a virtual client, physical checkout remains ours
      expect(two.virtualReleases).toBe(1);
      expect(lab.diagnostics()).toMatchObject({ occupied: 2, idleWorkers: 0 });
      const observed = await db.query("SELECT query, state FROM pg_stat_activity WHERE pid=$1 AND backend_start::text=$2", [one.identity.pid, one.identity.backendStart]);
      expect(observed.rows[0].state).toBe("idle");
      expect(observed.rows[0].query).toBe(`SELECT 1 /* jata_barrier_${one.identity.generation} */`);
      expect(one.release(one.identity.generation)).toBe(false);
      expect(await one.verify("stale")).toBe(false);
      expect(await Promise.all([one.verify(one.identity.generation), two.verify(two.identity.generation)])).toEqual([true, true]);
      expect(one.terminalRecord()).toMatchObject({ generation: one.identity.generation, session: one.identity,
        execution: "independently-verified-idle-after-barrier", cancellation: "not-dispatched-by-lab", externalDelayedCancellation: "unknown", connection: "held" });
      expect(await one.verify(one.identity.generation)).toBe(false);
      expect(one.release(one.identity.generation)).toBe(true);
      expect(one.terminalRecord().connection).toBe("released");
      expect(one.release(one.identity.generation)).toBe(false);
      expect(two.release(two.identity.generation)).toBe(true);
      expect(lab.diagnostics()).toMatchObject({ occupied: 0, idleWorkers: 2 });
      const next = await lab.acquire();
      expect([one.identity.pid, two.identity.pid]).toContain(next.identity.pid);
      expect(next.identity.generation).not.toBe(one.identity.generation);
      expect(next.release(one.identity.generation)).toBe(false);
      expect(await next.verify(one.identity.generation)).toBe(false);
      expect(await next.run(0.05)).toBe(true);
      expect(await until(() => next.verify(next.identity.generation))).toBe(true);
      expect(next.release(next.identity.generation)).toBe(true);
    } finally { await lab.shutdown(); await db.end(); }
  }, 15000);

  it("does not release when an independent verifier is unavailable", async () => {
    const lab = await OwnedAdapterLab.create();
    try {
      const lease = await lab.acquire();
      expect(await lease.run(0.1)).toBe(true);
      lab.breakObserver();
      expect(await lease.verify(lease.identity.generation)).toBe(false);
      expect(lease.phase).toBe("QUARANTINED");
      expect(lease.release(lease.identity.generation)).toBe(false);
      expect(lab.diagnostics()).toMatchObject({ occupied: 1, quarantined: 1, observerHealthy: false });
      await expect(lab.acquire()).rejects.toThrow("unavailable");
    } finally { await lab.shutdown(); }
  }, 10000);

  it("quarantines externally canceled Prisma work rather than inferring terminal safety", async () => {
    const lab = await OwnedAdapterLab.create(); const db = await observer();
    try {
      const lease = await lab.acquire(); const work = lease.run(4);
      expect(await until(() => active(db, lease.identity))).toBe(true);
      expect((await db.query("SELECT pg_cancel_backend($1) AS sent", [lease.identity.pid])).rows[0].sent).toBe(true);
      expect(await work).toBe(false);
      expect(lease.phase).toBe("QUARANTINED");
      expect(await lease.verify(lease.identity.generation)).toBe(false);
      expect(lease.release(lease.identity.generation)).toBe(false);
      expect(lab.diagnostics()).toMatchObject({ occupied: 1, quarantined: 1, idleWorkers: 0 });
    } finally { await lab.shutdown(); await db.end(); }
  }, 12000);

  it("keeps Prisma work pinned across a real HTTP disconnect and requires verification before recovery", async () => {
    const lab = await OwnedAdapterLab.create(); const db = await observer();
    let give!: (value: { lease: Awaited<ReturnType<typeof lab.acquire>>; work: Promise<boolean> }) => void;
    const ready = new Promise<{ lease: Awaited<ReturnType<typeof lab.acquire>>; work: Promise<boolean> }>(resolve => { give = resolve; });
    const server = createServer(async (_req, res) => {
      const lease = await lab.acquire(); const work = lease.run(1.2); give({ lease, work });
      await work; if (!res.destroyed) res.end("done");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address(); if (!address || typeof address === "string") throw new Error("TCP required");
      const controller = new AbortController(); const request = fetch(`http://127.0.0.1:${address.port}/`, { signal: controller.signal }).catch(error => error);
      const { lease, work } = await ready;
      expect(await until(() => active(db, lease.identity))).toBe(true);
      expect(await Promise.race([work.then(() => "done"), delay(40).then(() => "timeout")])).toBe("timeout");
      controller.abort(); expect((await request).name).toBe("AbortError");
      expect(await active(db, lease.identity)).toBe(true);
      expect(lease.release(lease.identity.generation)).toBe(false);
      expect(lab.diagnostics().occupied).toBe(1);
      expect(await work).toBe(true);
      expect(lease.release(lease.identity.generation)).toBe(false);
      expect(await until(() => lease.verify(lease.identity.generation))).toBe(true);
      expect(lease.release(lease.identity.generation)).toBe(true);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await lab.shutdown(); await db.end(); }
  }, 12000);

  it("quarantines broken worker connections and never recovers from a local error", async () => {
    const lab = await OwnedAdapterLab.create(); const db = await observer();
    try {
      const lease = await lab.acquire(); const work = lease.run(4);
      expect(await until(() => active(db, lease.identity))).toBe(true);
      lease.breakConnection();
      expect(lease.retire("stale")).toBe(false);
      expect(lease.retire(lease.identity.generation)).toBe(true);
      expect(lease.retire(lease.identity.generation)).toBe(false);
      const replacement = await lab.acquire();
      expect(replacement.identity.pid).not.toBe(lease.identity.pid);
      const newWork = replacement.run(0.2);
      await expect(lab.acquire()).rejects.toBeInstanceOf(OwnedAdapterBusy);
      expect(await work).toBe(false);
      expect(lease.phase).toBe("QUARANTINED");
      expect(await lease.verify(lease.identity.generation)).toBe(false);
      expect(lease.release(lease.identity.generation)).toBe(false);
      expect(await newWork).toBe(true);
      expect(await until(() => replacement.verify(replacement.identity.generation))).toBe(true);
      expect(replacement.release(replacement.identity.generation)).toBe(true);
      expect(lab.diagnostics()).toMatchObject({ occupied: 1, quarantined: 1, retired: 1 });
    } finally { await lab.shutdown(); await db.end(); }
  }, 12000);

  it("quarantines a server-terminated worker even when its backend disappears", async () => {
    const lab = await OwnedAdapterLab.create(); const db = await observer();
    try {
      const lease = await lab.acquire(); const work = lease.run(4);
      expect(await until(() => active(db, lease.identity))).toBe(true);
      expect((await db.query("SELECT pg_terminate_backend($1) AS sent", [lease.identity.pid])).rows[0].sent).toBe(true);
      expect(await work).toBe(false);
      expect(await until(async () => (await db.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND backend_start::text=$2", [lease.identity.pid, lease.identity.backendStart])).rowCount === 0)).toBe(true);
      expect(await lease.verify(lease.identity.generation)).toBe(false);
      expect(lease.release(lease.identity.generation)).toBe(false);
      expect(lease.terminalRecord()).toMatchObject({ phase: "QUARANTINED", execution: "unverified", externalDelayedCancellation: "unknown" });
      expect(lab.diagnostics().occupied).toBe(1);
    } finally { await lab.shutdown(); await db.end(); }
  }, 12000);

  it("shuts down active work without claiming remote termination or restoring capacity", async () => {
    const lab = await OwnedAdapterLab.create(); const db = await observer();
    try {
      const lease = await lab.acquire(); const work = lease.run(4);
      expect(await until(() => active(db, lease.identity))).toBe(true);
      await Promise.all([lab.shutdown(), lab.shutdown()]);
      expect(await work).toBe(false);
      expect(lease.release(lease.identity.generation)).toBe(false);
      expect(lab.diagnostics()).toMatchObject({ closed: true, occupied: 1, quarantined: 1 });
      await expect(lab.acquire()).rejects.toThrow("unavailable");
    } finally { await lab.shutdown(); await db.end(); }
  }, 12000);
});
