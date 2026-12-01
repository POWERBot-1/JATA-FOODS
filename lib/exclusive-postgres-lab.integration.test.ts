import { createServer } from "node:http";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { ExclusivePostgresLab, LAB_DATABASE_URL, LabBusy, matchesLabIdentity } from "../scripts/labs/exclusive-postgres";

const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === LAB_DATABASE_URL;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable collection database required in CI");
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return true; await delay(20); }
  return check();
}
async function observer() { const client = new Client({ connectionString: LAB_DATABASE_URL }); await client.connect(); return client; }
async function active(db: Client, identity: { pid: number; generation: string; backendStart: string }) {
  const result = await db.query("SELECT pid FROM pg_stat_activity WHERE pid=$1 AND backend_start::text=$2 AND state='active' AND query LIKE $3", [identity.pid, identity.backendStart, `%jata_${identity.generation}%`]);
  return result.rows.length === 1;
}

describe.skipIf(!enabled)("exclusive connection prototype on disposable direct PostgreSQL", () => {
  it("rejects any non-disposable database configuration before opening connections", async () => {
    const saved = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = "postgresql://not-disposable.invalid/example";
      await expect(ExclusivePostgresLab.create()).rejects.toThrow("Exact disposable local database required");
    } finally { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; }
  });

  it("owns one connection per generation and permits only independently verified completion and bounded reuse", async () => {
    const lab = await ExclusivePostgresLab.create(); const db = await observer();
    try {
      const previous = new Set<string>();
      for (let round = 0; round < 3; round++) {
        const [one, two] = await Promise.all([lab.acquire(), lab.acquire()]);
        expect(one.identity.pid).not.toBe(two.identity.pid);
        expect(previous.has(one.identity.generation)).toBe(false); previous.add(one.identity.generation);
        expect(previous.has(two.identity.generation)).toBe(false); previous.add(two.identity.generation);
        const first = one.start("sleep", 0.35), second = two.start("sleep", 0.35);
        expect(await until(async () => (await active(db, one.identity)) && (await active(db, two.identity)))).toBe(true);
        await expect(lab.acquire()).rejects.toBeInstanceOf(LabBusy);
        expect(lab.diagnostics()).toMatchObject({ capacity: 2, occupied: 2, workers: 2, idleWorkers: 0, waiting: 0 });
        expect(await one.verify(one.identity.generation)).toBe(false);
        expect(one.release(one.identity.generation)).toBe(false);
        expect(lab.complete(one, Symbol("forged"))).toBe(false);
        expect((await Promise.all([first, second])).every(result => result.kind === "success")).toBe(true);
        expect(await one.verify("stale")).toBe(false);
        expect(await Promise.all([one.verify(one.identity.generation), two.verify(two.identity.generation)])).toEqual([true, true]);
        expect(await one.verify(one.identity.generation)).toBe(false); // duplicate terminal event
        expect(lab.diagnostics().occupied).toBe(2); // verification alone does not release
        expect(one.release(one.identity.generation)).toBe(true);
        expect(one.release(one.identity.generation)).toBe(false);
        expect(two.release(two.identity.generation)).toBe(true);
        expect(lab.diagnostics()).toMatchObject({ occupied: 0, workers: 2 });
      }
      expect(JSON.stringify(lab.diagnostics())).not.toContain("jata_lab_");
    } finally { await lab.shutdown(); await db.end(); }
  }, 15000);

  it("verifies a specific server error before release and fences stale generations after reuse", async () => {
    const lab = await ExclusivePostgresLab.create();
    try {
      const old = await lab.acquire();
      expect(await old.start("error")).toMatchObject({ kind: "server-error", code: "22012" });
      expect(old.phase).toBe("TERMINATION_PENDING");
      expect(old.release(old.identity.generation)).toBe(false);
      expect(await until(() => old.verify(old.identity.generation))).toBe(true);
      expect(old.release(old.identity.generation)).toBe(true);
      const next = await lab.acquire();
      expect(next.identity.pid).toBe(old.identity.pid); // direct local pool reuse
      expect(next.identity.generation).not.toBe(old.identity.generation);
      const work = next.start("sleep", 0.2);
      expect(old.release(old.identity.generation)).toBe(false);
      expect(await old.cancel(old.identity.generation)).toBe(false);
      expect(await next.cancel(old.identity.generation)).toBe(false);
      expect(next.release(old.identity.generation)).toBe(false);
      expect(lab.diagnostics().occupied).toBe(1);
      expect((await work).kind).toBe("success");
      expect(await next.verify(next.identity.generation)).toBe(true);
      expect(next.release(next.identity.generation)).toBe(true);
    } finally { await lab.shutdown(); }
  }, 10000);

  it("keeps the checked-out connection through cancellation dispatch, delayed dispatch return and quarantine", async () => {
    const lab = await ExclusivePostgresLab.create({ cancelDispatchDelayMs: 600 }); const db = await observer();
    try {
      const lease = await lab.acquire();
      const work = lease.start("sleep", 4);
      expect(await until(() => active(db, lease.identity))).toBe(true);
      const cancellation = lease.cancel(lease.identity.generation);
      expect(lease.cancel(lease.identity.generation)).toBe(cancellation); // duplicate does not send twice
      expect(await work).toMatchObject({ kind: "server-error", code: "57014" });
      expect(await lease.verify(lease.identity.generation)).toBe(false); // delayed cancel return
      expect(lease.release(lease.identity.generation)).toBe(false);
      expect(lab.diagnostics()).toMatchObject({ occupied: 1, idleWorkers: 0 });
      expect(await cancellation).toBe(true); // transport dispatch, not proof
      expect(await lease.verify(lease.identity.generation)).toBe(false);
      expect(lease.phase).toBe("QUARANTINED");
      expect(lease.release(lease.identity.generation)).toBe(false);
    } finally { await lab.shutdown(); await db.end(); }
  }, 12000);

  it("rejects a late cancellation after natural completion and only reuses after observation", async () => {
    const lab = await ExclusivePostgresLab.create();
    try {
      const lease = await lab.acquire();
      expect((await lease.start("sleep", 0.05)).kind).toBe("success");
      expect(await lease.cancel(lease.identity.generation)).toBe(false);
      expect(lease.release(lease.identity.generation)).toBe(false);
      expect(await until(() => lease.verify(lease.identity.generation))).toBe(true);
      expect(lease.release(lease.identity.generation)).toBe(true);
      const next = await lab.acquire();
      expect(next.identity.pid).toBe(lease.identity.pid);
      expect((await next.start("sleep", 0.05)).kind).toBe("success");
      expect(await until(() => next.verify(next.identity.generation))).toBe(true);
      expect(next.release(next.identity.generation)).toBe(true);
    } finally { await lab.shutdown(); }
  }, 10000);

  it("holds an actually delayed cancel packet past natural completion and fences the next lease", async () => {
    const lab = await ExclusivePostgresLab.create({ cancelWriteDelayMs: 600 }); const db = await observer();
    try {
      const old = await lab.acquire(); const work = old.start("sleep", 0.2);
      expect(await until(() => active(db, old.identity))).toBe(true);
      const cancellation = old.cancel(old.identity.generation);
      expect((await work).kind).toBe("success");
      expect(await old.verify(old.identity.generation)).toBe(false);
      expect(old.release(old.identity.generation)).toBe(false);
      const newer = await lab.acquire();
      expect(newer.identity.pid).not.toBe(old.identity.pid);
      const nextWork = newer.start("sleep", 0.8);
      expect(await until(() => active(db, newer.identity))).toBe(true);
      expect(await cancellation).toBe(true); // local write and peer close, not delivery proof
      expect(await old.verify(old.identity.generation)).toBe(false);
      expect(old.release(old.identity.generation)).toBe(false);
      expect(await newer.cancel(old.identity.generation)).toBe(false);
      expect(newer.release(old.identity.generation)).toBe(false);
      expect(lab.diagnostics()).toMatchObject({ occupied: 2, quarantined: 1, cancellation: { requested: 1, dispatchReturned: 1 } });
      await expect(lab.acquire()).rejects.toBeInstanceOf(LabBusy);
      expect((await nextWork).kind).toBe("success");
      expect(await until(() => newer.verify(newer.identity.generation))).toBe(true);
      expect(newer.release(newer.identity.generation)).toBe(true);
    } finally { await lab.shutdown(); await db.end(); }
  }, 10000);

  it("retires the old local connection before a delayed cancel without releasing its reservation", async () => {
    const lab = await ExclusivePostgresLab.create({ cancelWriteDelayMs: 1000 }); const db = await observer();
    try {
      const old = await lab.acquire(); const oldWork = old.start("sleep", 0.15);
      expect(await until(() => active(db, old.identity))).toBe(true);
      const cancel = old.cancel(old.identity.generation);
      expect((await oldWork).kind).toBe("success");
      expect(old.retireConnection("stale")).toBe(false);
      expect(old.retireConnection(old.identity.generation)).toBe(true);
      expect(old.retireConnection(old.identity.generation)).toBe(false);
      expect(await until(async () => (await db.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND backend_start::text=$2", [old.identity.pid, old.identity.backendStart])).rowCount === 0, 500)).toBe(true);
      expect(lab.diagnostics()).toMatchObject({ occupied: 1, quarantined: 1, retiredWorkers: 1, cancellation: { dispatchPending: 1 } });
      expect(old.release(old.identity.generation)).toBe(false); // disappearance is not terminal proof
      const replacement = await lab.acquire();
      expect(replacement.identity.pid).not.toBe(old.identity.pid); // this run only; not a PID-reuse proof
      const replacementWork = replacement.start("sleep", 1.2);
      expect(await until(() => active(db, replacement.identity))).toBe(true);
      await expect(lab.acquire()).rejects.toBeInstanceOf(LabBusy);
      expect(await cancel).toBe(true); // local write/close, not server acknowledgment
      expect(await active(db, replacement.identity)).toBe(true);
      expect(await old.verify(old.identity.generation)).toBe(false);
      expect(old.release(old.identity.generation)).toBe(false);
      expect(await replacement.cancel(old.identity.generation)).toBe(false);
      expect(replacement.release(old.identity.generation)).toBe(false);
      expect((await replacementWork).kind).toBe("success");
      expect(await until(() => replacement.verify(replacement.identity.generation))).toBe(true);
      expect(replacement.release(replacement.identity.generation)).toBe(true);
      expect(lab.diagnostics()).toMatchObject({ occupied: 1, quarantined: 1, retiredWorkers: 1 });
      const next = await lab.acquire(); // only the independently verified replacement slot recovered
      expect((await next.start("sleep", 0.05)).kind).toBe("success");
      expect(await until(() => next.verify(next.identity.generation))).toBe(true);
      expect(next.release(next.identity.generation)).toBe(true);
      expect(lab.diagnostics()).toMatchObject({ occupied: 1, quarantined: 1 });
    } finally { await lab.shutdown(); await db.end(); }
  }, 10000);

  it("retains capacity when retiring a still-running worker during delayed cancellation", async () => {
    const lab = await ExclusivePostgresLab.create({ cancelWriteDelayMs: 600 }); const db = await observer();
    try {
      const old = await lab.acquire(); const work = old.start("sleep", 2);
      expect(await until(() => active(db, old.identity))).toBe(true);
      const cancel = old.cancel(old.identity.generation);
      expect(old.retireConnection(old.identity.generation)).toBe(true);
      expect(await active(db, old.identity)).toBe(true); // local retirement did not stop remote work
      const replacement = await lab.acquire(); const nextWork = replacement.start("sleep", 1);
      expect(await until(() => active(db, replacement.identity))).toBe(true);
      await expect(lab.acquire()).rejects.toBeInstanceOf(LabBusy);
      await Promise.all([work, cancel]);
      expect(old.phase).toBe("QUARANTINED");
      expect(await old.verify(old.identity.generation)).toBe(false);
      expect(old.release(old.identity.generation)).toBe(false);
      expect((await nextWork).kind).toBe("success");
      expect(await until(() => replacement.verify(replacement.identity.generation))).toBe(true);
      expect(replacement.release(replacement.identity.generation)).toBe(true);
      expect(lab.diagnostics()).toMatchObject({ occupied: 1, quarantined: 1, retiredWorkers: 1 });
    } finally { await lab.shutdown(); await db.end(); }
  }, 10000);

  it("does not let an older cancellation error release a newer active lease", async () => {
    const lab = await ExclusivePostgresLab.create({ cancelWriteDelayMs: 200 }); const db = await observer();
    try {
      const old = await lab.acquire(); const work = old.start("sleep", 3);
      expect(await until(() => active(db, old.identity))).toBe(true);
      const cancel = old.cancel(old.identity.generation);
      const newer = await lab.acquire(); const nextWork = newer.start("sleep", 0.8);
      expect(await until(() => active(db, newer.identity))).toBe(true);
      expect(await work).toMatchObject({ kind: "server-error", code: "57014" });
      await cancel;
      expect(await old.verify(old.identity.generation)).toBe(false);
      expect(old.release(old.identity.generation)).toBe(false);
      expect(await newer.verify(old.identity.generation)).toBe(false);
      expect(newer.release(old.identity.generation)).toBe(false);
      expect(await active(db, newer.identity)).toBe(true);
      expect(lab.diagnostics().occupied).toBe(2);
      expect((await nextWork).kind).toBe("success");
      expect(await until(() => newer.verify(newer.identity.generation))).toBe(true);
      expect(newer.release(newer.identity.generation)).toBe(true);
    } finally { await lab.shutdown(); await db.end(); }
  }, 10000);

  it.each(["drop", "wrong-key"] as const)("quarantines when cancel transport is %s and the operation continues", async fault => {
    const lab = await ExclusivePostgresLab.create({ cancelFault: fault }); const db = await observer();
    try {
      const lease = await lab.acquire(); const work = lease.start("sleep", 0.8);
      expect(await until(() => active(db, lease.identity))).toBe(true);
      const result = await lease.cancel(lease.identity.generation);
      expect(result).toBe(fault === "wrong-key");
      expect(await active(db, lease.identity)).toBe(true);
      expect(lease.release(lease.identity.generation)).toBe(false);
      expect((await work).kind).toBe("success");
      expect(await lease.verify(lease.identity.generation)).toBe(false);
      expect(lease.phase).toBe("QUARANTINED");
      expect(lab.diagnostics()).toMatchObject({ occupied: 1, quarantined: 1, cancellation: { requested: 1, dispatchReturned: 1 }, verification: { unavailableOrRejected: 1 } });
    } finally { await lab.shutdown(); await db.end(); }
  }, 10000);

  it("rejects identity collisions and unrelated backend observations, including same PID with a new start", async () => {
    const lab = await ExclusivePostgresLab.create();
    try {
      const lease = await lab.acquire(); const identity = lease.identity;
      const row = { pid: identity.pid, backend_start: identity.backendStart, server_start: identity.serverStart, database_name: identity.database, application_name: identity.label, state: "idle", query: "" };
      expect(matchesLabIdentity(identity, row)).toBe(true);
      for (const changed of [{ pid: row.pid + 1 }, { backend_start: "different" }, { server_start: "different" }, { database_name: "different" }, { application_name: "different" }]) {
        expect(matchesLabIdentity(identity, { ...row, ...changed })).toBe(false);
      }
      expect(lease.release(identity.generation)).toBe(false);
      expect((await lease.start("sleep", 0.05)).kind).toBe("success");
      expect(await until(() => lease.verify(identity.generation))).toBe(true);
      expect(lease.release(identity.generation)).toBe(true);
    } finally { await lab.shutdown(); }
  }, 10000);

  it.each(["backend-start", "label", "query", "state"] as const)("refuses a corrupted %s observation in the release path", async verificationFault => {
    const lab = await ExclusivePostgresLab.create({ verificationFault });
    try {
      const lease = await lab.acquire();
      expect((await lease.start("sleep", 0.05)).kind).toBe("success");
      expect(await lease.verify(lease.identity.generation)).toBe(false);
      expect(lease.phase).toBe("QUARANTINED");
      expect(lease.release(lease.identity.generation)).toBe(false);
      expect(lab.diagnostics()).toMatchObject({ occupied: 1, quarantined: 1, verification: { unavailableOrRejected: 1 } });
    } finally { await lab.shutdown(); }
  }, 10000);

  it("quarantines cancellation racing natural completion", async () => {
    for (let iteration = 0; iteration < 3; iteration++) {
      const lab = await ExclusivePostgresLab.create({ cancelDispatchDelayMs: 100 });
      try {
        const lease = await lab.acquire();
        const work = lease.start("sleep", 0.001);
        const cancellation = lease.cancel(lease.identity.generation);
        const [outcome, sent] = await Promise.all([work, cancellation]);
        expect(typeof sent).toBe("boolean");
        expect(["success", "server-error"]).toContain(outcome.kind);
        expect(await lease.verify(lease.identity.generation)).toBe(false);
        expect(lease.phase).toBe("QUARANTINED");
        expect(lease.release(lease.identity.generation)).toBe(false);
        expect(lab.diagnostics().occupied).toBe(1);
      } finally { await lab.shutdown(); }
    }
  }, 10000);

  it("quarantines a cancellation from a different source without inferring attribution", async () => {
    const lab = await ExclusivePostgresLab.create(); const db = await observer();
    try {
      const lease = await lab.acquire();
      const work = lease.start("sleep", 4);
      expect(await until(() => active(db, lease.identity))).toBe(true);
      expect((await db.query("SELECT pg_cancel_backend($1) AS sent", [lease.identity.pid])).rows[0].sent).toBe(true);
      expect(await work).toMatchObject({ kind: "server-error", code: "57014" });
      expect(await lease.verify(lease.identity.generation)).toBe(false);
      expect(lease.phase).toBe("QUARANTINED");
      expect(lease.release(lease.identity.generation)).toBe(false);
    } finally { await lab.shutdown(); await db.end(); }
  }, 10000);

  it("does not free capacity when a caller wait times out or a real HTTP client disconnects", async () => {
    const lab = await ExclusivePostgresLab.create(); const db = await observer();
    let resolveLease!: (value: Awaited<ReturnType<typeof lab.acquire>>) => void;
    let resolveWork!: (value: { work: Promise<unknown> }) => void;
    const gotLease = new Promise<Awaited<ReturnType<typeof lab.acquire>>>(resolve => { resolveLease = resolve; });
    const gotWork = new Promise<{ work: Promise<unknown> }>(resolve => { resolveWork = resolve; });
    const server = createServer(async (_req, res) => {
      const lease = await lab.acquire(); resolveLease(lease);
      const work = lease.start("sleep", 1.5); resolveWork({ work });
      await work; if (!res.destroyed) res.end("done");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address(); if (!address || typeof address === "string") throw new Error("Expected TCP port");
      const controller = new AbortController();
      const request = fetch(`http://127.0.0.1:${address.port}/`, { signal: controller.signal }).catch(error => error);
      const lease = await gotLease; const { work } = await gotWork;
      expect(await until(() => active(db, lease.identity))).toBe(true);
      const waited = await Promise.race([work.then(() => "completed"), delay(40).then(() => "caller-timeout")]);
      expect(waited).toBe("caller-timeout");
      controller.abort(); expect((await request).name).toBe("AbortError");
      expect(await active(db, lease.identity)).toBe(true);
      expect(lab.diagnostics().occupied).toBe(1);
      expect(lease.release(lease.identity.generation)).toBe(false);
      await work;
      const diagnostics = lab.diagnostics();
      expect(diagnostics.oldestOperationAgeSeconds).toBeGreaterThanOrEqual(1);
      expect(diagnostics.oldestOperationAgeSeconds).toBeLessThanOrEqual(86400);
      expect(JSON.stringify(diagnostics)).not.toContain(lease.identity.generation);
      expect(JSON.stringify(diagnostics)).not.toContain(lease.identity.label);
      expect(await lease.verify(lease.identity.generation)).toBe(true);
      expect(lease.release(lease.identity.generation)).toBe(true);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await lab.shutdown(); await db.end(); }
  }, 12000);

  it("quarantines ambiguous lost connections and observed backend termination without automatic recovery", async () => {
    const lab = await ExclusivePostgresLab.create({ cancelDispatchDelayMs: 400 }); const db = await observer();
    try {
      const broken = await lab.acquire();
      const work = broken.start("sleep", 4);
      expect(await until(() => active(db, broken.identity))).toBe(true);
      const cancellation = broken.cancel(broken.identity.generation);
      broken.breakConnection();
      await Promise.all([work, cancellation]);
      expect(broken.phase).toBe("QUARANTINED");
      expect(await broken.verify(broken.identity.generation)).toBe(false);
      expect(broken.release(broken.identity.generation)).toBe(false);
      const terminated = await lab.acquire();
      const running = terminated.start("sleep", 4);
      expect(await until(() => active(db, terminated.identity))).toBe(true);
      expect((await db.query<{ sent: boolean }>("SELECT pg_terminate_backend($1) AS sent", [terminated.identity.pid])).rows[0].sent).toBe(true);
      await running;
      expect(await until(async () => (await db.query("SELECT pid FROM pg_stat_activity WHERE pid=$1 AND backend_start::text=$2", [terminated.identity.pid, terminated.identity.backendStart])).rows.length === 0)).toBe(true);
      expect(terminated.phase).toBe("QUARANTINED");
      expect(await terminated.verify(terminated.identity.generation)).toBe(false);
      expect(terminated.release(terminated.identity.generation)).toBe(false);
      expect(lab.diagnostics()).toMatchObject({ occupied: 2, quarantined: 2 });
      await expect(lab.acquire()).rejects.toBeInstanceOf(LabBusy);

    } finally { await lab.shutdown(); await db.end(); }
  }, 12000);

  it("quarantines rather than reuses when the independent observer is lost", async () => {
    const lab = await ExclusivePostgresLab.create();
    try {
      const lease = await lab.acquire();
      expect((await lease.start("sleep", 0.1)).kind).toBe("success");
      lab.breakObserver();
      expect(await lease.verify(lease.identity.generation)).toBe(false);
      expect(lease.phase).toBe("QUARANTINED");
      expect(lease.release(lease.identity.generation)).toBe(false);
      expect(lab.diagnostics()).toMatchObject({ occupied: 1, quarantined: 1, observerHealthy: false });
      await expect(lab.acquire()).rejects.toThrow("unavailable");
    } finally { await lab.shutdown(); }
  }, 10000);

  it("shuts down a retired worker with cancel delivery still pending without recovering its reservation", async () => {
    const lab = await ExclusivePostgresLab.create({ cancelWriteDelayMs: 1000 }); const db = await observer();
    try {
      const lease = await lab.acquire(); const work = lease.start("sleep", 3);
      expect(await until(() => active(db, lease.identity))).toBe(true);
      const cancel = lease.cancel(lease.identity.generation);
      expect(lease.retireConnection(lease.identity.generation)).toBe(true);
      await lab.shutdown();
      await work;
      expect(await cancel).toBe(false); // shutdown destroyed unsent local cancel socket
      expect(lease.release(lease.identity.generation)).toBe(false);
      expect(lab.diagnostics()).toMatchObject({ closed: true, occupied: 1, quarantined: 1, retiredWorkers: 1, cancelSockets: 0 });
      await expect(lab.acquire()).rejects.toThrow("unavailable");
    } finally { await lab.shutdown(); await db.end(); }
  }, 10000);

  it("shuts down during acquisition without leaving a checked-out worker", async () => {
    const lab = await ExclusivePostgresLab.create();
    const acquiring = lab.acquire();
    const closing = lab.shutdown();
    const result = await Promise.allSettled([acquiring, closing]);
    expect(result[1].status).toBe("fulfilled");
    expect(lab.diagnostics()).toMatchObject({ closed: true, workers: 0 });
    await expect(lab.acquire()).rejects.toThrow("unavailable");
  }, 10000);

  it("shuts down outstanding operations without treating process cleanup as terminal proof", async () => {
    const lab = await ExclusivePostgresLab.create(); const db = await observer();
    try {
      const [one, two] = await Promise.all([lab.acquire(), lab.acquire()]);
      const results = [one.start("sleep", 4), two.start("sleep", 4)];
      expect(await until(async () => (await active(db, one.identity)) && (await active(db, two.identity)))).toBe(true);
      await Promise.all([lab.shutdown(), lab.shutdown()]);
      await Promise.all(results);
      expect(lab.diagnostics()).toMatchObject({ closed: true, occupied: 2, quarantined: 2 });
      expect(one.release(one.identity.generation)).toBe(false);
      await expect(lab.acquire()).rejects.toThrow("unavailable");
    } finally { await lab.shutdown(); await db.end(); }
  }, 12000);
});
