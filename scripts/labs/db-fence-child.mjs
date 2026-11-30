// DISPOSABLE cross-process fence experiment ONLY. Not a worker or a library.
//
// Connects as the throwaway run role created by db-fence-fixture.sql and
// exercises the transaction-scoped fence from a separate OS process.
//
// Actions:
//   hold    BEGIN, claim, report ready over IPC, then obey messages:
//             "write"     one guarded INSERT/UPDATE plus guarded read
//             "raw-write" one UNGUARDED (not claimed) statement, for evidence
//             "commit"    COMMIT and report
//             "rollback"  ROLLBACK and report
//             "reclaim"   attempt claim again in a NEW transaction
//           stays alive until "exit" or parent disconnect.
//   attempt  BEGIN, claim, one guarded write, COMMIT; report each step.
//   stale    no claim at all: attempt INSERT, UPDATE, SELECT, TRUNCATE, COPY.
//   reclaim  BEGIN, claim with an old generation, report; ROLLBACK.
//   read     no claim: probe every read route that must fail explicitly
//            (direct table, controlled function, view, guard_read) and report
//            SQLSTATE plus returned row counts. Used to prove the read hardening
//            from a separate OS process with the same workload credentials.
import { Client } from "pg";

const url = process.env.JATA_FENCE_CHILD_URL ?? "";
const schema = process.argv[2] ?? "";
const action = process.argv[3] ?? "";
const slot = Number(process.argv[4]);
const generation = process.argv[5] ?? "";

if (process.env.JATA_FOODS_INTEGRATION !== "1") throw new Error("Disposable integration gate required");
const parsed = (() => { try { return new URL(url); } catch { return null; } })();
if (
  !parsed || parsed.protocol !== "postgresql:" ||
  parsed.hostname !== "127.0.0.1" || parsed.port !== "5432" ||
  parsed.pathname !== "/jata_foods_ci" || parsed.search !== "" ||
  !/^jata_fence_rt_[0-9a-f]{1,24}$/.test(parsed.username)
) throw new Error("Exact disposable direct database and fixture run role required");
if (!/^jata_fence_[0-9a-f]{1,24}$/.test(schema)) throw new Error("Invalid fixture schema");
if (!Number.isInteger(slot) || slot < 0 || slot > 7) throw new Error("Invalid slot");
if (!/^[0-9a-f]{32}$/.test(generation)) throw new Error("Invalid generation");
if (!["hold", "attempt", "stale", "reclaim", "unfenced-hold", "read"].includes(action)) throw new Error("Invalid action");

const send = (value) => { if (process.send) process.send(value); else console.log(JSON.stringify(value)); };
const fail = (phase, error) => ({ phase, code: error?.code ?? null, message: error?.message ?? String(error) });
// The child is deliberately allowed to sit idle in a transaction so its
// process can be killed mid-flight; the fence, not this timeout, must contain it.
const db = new Client({ connectionString: url, connectionTimeoutMillis: 2000, query_timeout: 60000 });
db.on("error", () => {});
await db.connect();

const claim = () => db.query(`SELECT ${schema}.claim($1, $2) AS ok`, [slot, generation]);
const read = () => db.query(`SELECT id, value FROM ${schema}.guard_read($1)`, [slot]);
const write = () => db.query(
  `INSERT INTO ${schema}.secret_value (slot, id, value) VALUES ($1, 1, $2)
   ON CONFLICT (slot, id) DO UPDATE SET value = EXCLUDED.value RETURNING id`,
  [slot, generation],
);
const bareWrite = () => db.query(`UPDATE ${schema}.secret_value SET value = $2 WHERE slot = $1`, [slot, generation]);
const bareRead = () => db.query(`SELECT id, value FROM ${schema}.secret_value WHERE slot = $1`, [slot]);
const identity = async () => {
  const row = (await db.query("SELECT pg_backend_pid() AS pid, pg_current_xact_id()::text AS xid")).rows[0];
  return { pid: row.pid, xid: row.xid };
};

try {
  if (action === "stale") {
    const out = {};
    out.insert = await db.query(`INSERT INTO ${schema}.secret_value (slot, id, value) VALUES ($1, 99, $2)`, [slot, generation]).then(r => ({ rows: r.rowCount }), e => fail("insert", e));
    out.update = await bareWrite().then(r => ({ rows: r.rowCount }), e => fail("update", e));
    out.select = await bareRead().then(r => ({ rows: r.rowCount }), e => fail("select", e));
    out.truncate = await db.query(`TRUNCATE ${schema}.secret_value`).then(() => ({ rows: "truncated" }), e => fail("truncate", e));
    out.copy = await db.query(`COPY ${schema}.secret_value FROM STDIN`).then(() => ({ rows: "copied" }), e => fail("copy", e));
    out.slotRead = await db.query(`SELECT * FROM ${schema}.slot`).then(r => ({ rows: r.rowCount }), e => fail("slotRead", e));
    out.revoke = await db.query(`SELECT ${schema}.revoke($1, $2)`, [slot, generation]).then(() => ({ rows: "revoked" }), e => fail("revoke", e));
    out.admit = await db.query(`SELECT ${schema}.admit($1, $2)`, [slot, generation]).then(() => ({ rows: "admitted" }), e => fail("admit", e));
    send({ action, pid: (await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid, ...out });
  } else if (action === "reclaim") {
    await db.query("BEGIN");
    const out = await claim().then(() => ({ claim: "ok" }), e => ({ claim: fail("claim", e) }));
    await db.query("ROLLBACK");
    send({ action, ...out });
  } else if (action === "attempt") {
    const out = {};
    await db.query("BEGIN");
    // This function deliberately raises on an unauthorized generation. Without
    // a savepoint the raise would abort the transaction and mask every later
    // result, so each probe runs inside its own savepoint and the block is
    // rolled back explicitly below.
    await db.query("SAVEPOINT probe");
    out.claim = await claim().then(() => "ok", async e => { await db.query("ROLLBACK TO SAVEPOINT probe").catch(() => {}); return fail("claim", e); });
    out.identity = await identity();
    out.write = out.claim === "ok" ? await write().then(r => ({ rows: r.rowCount }), e => fail("write", e)) : { skipped: true };
    out.read = out.claim === "ok" ? await read().then(r => ({ rows: r.rowCount }), e => fail("read", e)) : { skipped: true };
    out.commit = await db.query("COMMIT").then(() => "ok", e => fail("commit", e)).then(v => v);
    send({ action, ...out });
  } else if (action === "read") {
    // Every route must raise; "rows" must never appear for an unauthorized read.
    // The control route from the base fixture (direct table SELECT under RLS) is
    // included so a regression to silent empty reads is visible here.
    const attempt = async (label, sql) => ({
      label,
      outcome: await db.query(sql).then(r => ({ rows: r.rowCount }), e => fail(label, e)),
    });
    const results = [
      await attempt("direct-select", `SELECT id, value FROM ${schema}.secret_value WHERE slot = ${slot}`),
      await attempt("controlled-read", `SELECT id, value FROM ${schema}.read_secret(${slot})`),
      await attempt("view-read", `SELECT id, value FROM ${schema}.v_read_secret`),
      await attempt("legacy-guard-read", `SELECT id, value FROM ${schema}.guard_read(${slot})`),
      await attempt("controlled-write", `SELECT ${schema}.write_secret(${slot}, 1, 'child')`),
    ];
    send({ action, ready: true, results, identity: await identity() });
    // Close the connection and channel so a parent awaiting process exit is not
    // held open by the IPC handle (same defect the control path had).
    await db.end().catch(() => {});
    if (process.disconnect) process.disconnect();
  } else if (action === "unfenced-hold") {
    // Control: the unsafe durable-ledger shape. The role update succeeds and is
    // committed, then the process signals and waits to be "released" by an
    // external quarantine. Nothing server-side holds it, so a resume still
    // sends SQL. This is the counterexample the fence is compared against.
    const out = {};
    out.update = await db.query(`UPDATE ${schema}.secret_value SET value = $2 WHERE slot = $1`, [slot, generation])
      .then(r => ({ rows: r.rowCount }), e => fail("update", e));
    out.identity = await identity();
    send({ ready: true, action, ...out });
    const message = await new Promise(resolve => { process.once("message", resolve); process.once("disconnect", () => resolve("exit")); });
    if (message !== "resume") throw new Error("Unexpected control message");
    out.write = await write().then(r => ({ rows: r.rowCount }), e => fail("write", e));
    // Disconnect the IPC channel explicitly after replying; otherwise the
    // child's event loop stays alive until the parent goes away.
    send({ step: "resume", ...out });
    await db.end().catch(() => {});
    if (process.disconnect) process.disconnect();
    process.exitCode = 0;
  } else {
    const out = {};
    await db.query("BEGIN");
    out.claim = await claim().then(() => "ok", async e => { await db.query("ROLLBACK TO SAVEPOINT probe").catch(() => {}); return fail("claim", e); });
    if (out.claim !== "ok") { await db.query("ROLLBACK").catch(() => {}); send({ action, ...out }); }
    else {
      out.identity = await identity();
      send({ ready: true, pid: process.pid, ...out });
      let running = true;
      while (running) {
        const message = await new Promise(resolve => {
          process.once("message", resolve);
          process.once("disconnect", () => resolve("exit"));
        });
        if (message === "write") await write().then(r => send({ step: "write", rows: r.rowCount }), e => send({ step: "write", ...fail("write", e) }));
        else if (message === "read") await read().then(r => send({ step: "read", rows: r.rowCount }), e => send({ step: "read", ...fail("read", e) }));
        else if (message === "raw-write") await bareWrite().then(r => send({ step: "raw-write", rows: r.rowCount }), e => send({ step: "raw-write", ...fail("raw-write", e) }));
        else if (message === "commit") { await db.query("COMMIT").then(() => send({ step: "commit", result: "committed" }), e => send({ step: "commit", ...fail("commit", e) })); running = false; }
        else if (message === "rollback") { await db.query("ROLLBACK").then(() => send({ step: "rollback", result: "rolled-back" }), e => send({ step: "rollback", ...fail("rollback", e) })); running = false; }
        else if (message === "reclaim") {
          await claim().then(() => send({ step: "reclaim", result: "ok" }), e => send({ step: "reclaim", ...fail("reclaim", e) }));
        } else if (message === "exit") running = false;
      }
      await db.end().catch(() => {});
      process.exitCode = 0;
    }
  }
} catch (error) {
  send({ fatal: fail("top", error) });
  process.exitCode = 1;
} finally {
  if (action !== "hold" && action !== "unfenced-hold") await db.end().catch(() => {});
}
