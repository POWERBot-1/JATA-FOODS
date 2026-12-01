// DISPOSABLE lab worker for the collection executor. Not a production worker.
//
// Connects as the throwaway workload role, claims a tenant-bound slot, then runs
// a long protected statement so the parent can kill this *process* and measure
// what happens to the *database session*. Killing a process and ending a session
// are different events; this worker exists to keep that distinction observable.
import { Client } from "pg";

const [schema, url, generation, slotText] = process.argv.slice(2);
const slot = Number(slotText);

if (process.env.JATA_FOODS_INTEGRATION !== "1") throw new Error("Disposable integration gate required");
const parsed = (() => { try { return new URL(url); } catch { return null; } })();
if (
  !parsed || parsed.protocol !== "postgresql:" ||
  parsed.hostname !== "127.0.0.1" || parsed.port !== "5432" ||
  parsed.pathname !== "/jata_foods_ci" || parsed.search !== "" ||
  !/^jata_fence_rt_[0-9a-f]{1,24}$/.test(parsed.username)
) throw new Error("Exact disposable direct database and fixture run role required");
if (!/^jata_fence_[0-9a-f]{1,24}$/.test(schema ?? "")) throw new Error("Invalid fixture schema");
if (!/^[0-9a-f]{32}$/.test(generation ?? "")) throw new Error("Invalid generation");
if (!Number.isInteger(slot) || slot < 0 || slot > 7) throw new Error("Invalid slot");

const send = (value) => { if (process.send) process.send(value); };

const db = new Client({ connectionString: url, connectionTimeoutMillis: 2000, statement_timeout: 6000 });
db.on("error", () => {});
await db.connect();

const pid = (await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
await db.query("BEGIN");
await db.query(`SELECT ${schema}.claim_tenant($1, $2, 'tenant-a')`, [slot, generation]);
// The parent may kill us at any point after this line. Until COMMIT, the claim is
// uncommitted and PostgreSQL will roll it back when the session ends.
send({ step: "ready", pid });

// Long protected work; the server-side statement_timeout is the only deadline.
const outcome = await db
  .query("SELECT pg_sleep(6) AS slept")
  .then(() => "completed", error => error?.code ?? "failed");
await db.query("COMMIT").catch(() => {});
send({ step: "terminal", result: outcome, backendTerminal: true });
await db.end().catch(() => {});
if (process.disconnect) process.disconnect();
