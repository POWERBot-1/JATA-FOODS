import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

// Intentionally unsafe counterexample, strictly disposable direct PostgreSQL.
// It must never be used as an application cancellation implementation.
const url = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === url;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable collection database required in CI");
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn: () => Promise<boolean>) {
  const end = Date.now() + 5000;
  while (Date.now() < end) { if (await fn()) return true; await delay(20); }
  return fn();
}
async function dispatch(pid: number, key: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: 5432 });
    socket.setTimeout(1500, () => socket.destroy(new Error("cancel socket timeout")));
    socket.once("error", reject);
    socket.once("connect", () => {
      const packet = Buffer.alloc(16);
      packet.writeInt32BE(16, 0); packet.writeInt32BE(80877102, 4); packet.writeInt32BE(pid, 8); packet.writeInt32BE(key, 12);
      socket.write(packet);
    });
    socket.once("close", hadError => { if (!hadError) resolve(); });
  });
}

describe.skipIf(!enabled)("unsafe stale cancel counterexample on direct disposable PostgreSQL", () => {
  it("shows an old request can cancel new work on the same backend if ownership is released too early", async () => {
    const worker = new Client({ connectionString: url, statement_timeout: 6500 });
    const db = new Client({ connectionString: url });
    worker.on("error", () => {});
    await worker.connect(); await db.connect();
    try {
      const internal = worker as Client & { processID: number; secretKey: number };
      expect(Number.isInteger(internal.processID)).toBe(true); expect(Number.isInteger(internal.secretKey)).toBe(true);
      const info = (await db.query<{ start: string }>("SELECT backend_start::text AS start FROM pg_stat_activity WHERE pid=$1", [internal.processID])).rows[0];
      expect(info).toBeTruthy();
      const a = `hazard_a_${randomUUID().replaceAll("-", "")}`, b = `hazard_b_${randomUUID().replaceAll("-", "")}`;
      const matches = async (marker: string, state: string) => (await db.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND backend_start::text=$2 AND state=$3 AND query LIKE $4", [internal.processID, info.start, state, `%${marker}%`])).rowCount === 1;
      const first = worker.query(`SELECT pg_sleep(0.2) /* ${a} */`);
      expect(await until(() => matches(a, "active"))).toBe(true);
      // A cancellation for A is intentionally held locally before transmission.
      await first; expect(await until(() => matches(a, "idle"))).toBe(true);
      const second = worker.query(`SELECT pg_sleep(4) /* ${b} */`);
      const settled = second.then(() => ({ code: "success" }), error => ({ code: error.code as string }));
      expect(await until(() => matches(b, "active"))).toBe(true);
      await dispatch(internal.processID, internal.secretKey); // old request, no operation identity on wire
      expect(await settled).toEqual({ code: "57014" });
      expect(await until(() => matches(b, "idle"))).toBe(true);
      // The socket close is not an acknowledgment; this controlled observation
      // is the counterexample, not proof for any other backend or topology.
    } finally { await worker.end(); await db.end(); }
  }, 12000);
});
