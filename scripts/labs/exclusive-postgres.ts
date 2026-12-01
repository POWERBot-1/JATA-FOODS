import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { Client, DatabaseError, Pool, type PoolClient } from "pg";

// Experimental, disposable direct-PostgreSQL lab ONLY. Never import into app code.
export const LAB_DATABASE_URL = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const MAX_WORKERS = 2;
const INTERNAL = Symbol("lab-internal");
const DELAY = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
export type Phase = "CONNECTION_ACQUIRED" | "OPERATION_STARTED" | "CANCELLATION_REQUESTED" | "TERMINATION_PENDING" | "TERMINATED_CONFIRMED" | "CONNECTION_REUSABLE" | "QUARANTINED";
type Identity = { generation: string; pid: number; backendStart: string; serverStart: string; database: string; label: string };
type Observation = { pid: number; backend_start: string; server_start: string; database_name: string; application_name: string; state: string; query: string };
// Pure matching helper: a PID on its own is never an operation identity.
export function matchesLabIdentity(identity: Identity, row: Observation): boolean {
  return row.pid === identity.pid && row.backend_start === identity.backendStart && row.server_start === identity.serverStart && row.database_name === identity.database && row.application_name === identity.label;
}
type CancelFault = "none" | "drop" | "wrong-key";
type VerificationFault = "none" | "backend-start" | "label" | "query" | "state";
type Worker = PoolClient & { processID?: number; secretKey?: number; connection: { stream: Socket } };
type Outcome = { kind: "success" } | { kind: "server-error"; code: string } | { kind: "ambiguous" };
export class LabBusy extends Error {}

/** A distinct lab guard/pool: 2 workers, 1 observer, and at most 2 transient cancel sockets. */
export class ExclusivePostgresLab {
  readonly #pool = new Pool({ connectionString: LAB_DATABASE_URL, max: MAX_WORKERS, connectionTimeoutMillis: 1500, statement_timeout: 6500, query_timeout: 8000 });
  readonly #observer = new Client({ connectionString: LAB_DATABASE_URL, connectionTimeoutMillis: 1500, query_timeout: 2500 });
  readonly #leases = new Set<ExclusiveLease>();
  readonly #cancelSockets = new Set<Socket>();
  readonly #pending = new Set<Promise<ExclusiveLease>>();
  readonly #setupWorkers = new Set<Worker>();
  #reserved = 0;
  #failedReservations = 0;
  #closed = false;
  #shutdown?: Promise<void>;
  #observerHealthy = true;
  readonly #cancelDispatchDelayMs: number;
  readonly #cancelWriteDelayMs: number;
  readonly #cancelFault: CancelFault;
  readonly #verificationFault: VerificationFault;
  private constructor(cancelDispatchDelayMs: number, cancelWriteDelayMs: number, cancelFault: CancelFault, verificationFault: VerificationFault) {
    this.#cancelDispatchDelayMs = cancelDispatchDelayMs;
    this.#cancelWriteDelayMs = cancelWriteDelayMs;
    this.#cancelFault = cancelFault;
    this.#verificationFault = verificationFault;
    this.#pool.on("error", () => {});
    this.#observer.on("error", () => { this.#observerHealthy = false; });
  }
  static async create(options: { cancelDispatchDelayMs?: number; cancelWriteDelayMs?: number; cancelFault?: CancelFault; verificationFault?: VerificationFault } = {}) {
    if (process.env.JATA_FOODS_INTEGRATION !== "1" || process.env.DATABASE_URL !== LAB_DATABASE_URL) throw new Error("Exact disposable local database required");
    const delay = options.cancelDispatchDelayMs ?? 0;
    const writeDelay = options.cancelWriteDelayMs ?? 0;
    const fault = options.cancelFault ?? "none";
    const verificationFault = options.verificationFault ?? "none";
    if (![delay, writeDelay].every(value => Number.isInteger(value) && value >= 0 && value <= 1000) || !["none", "drop", "wrong-key"].includes(fault) || !["none", "backend-start", "label", "query", "state"].includes(verificationFault)) throw new Error("Invalid test fault");
    const lab = new ExclusivePostgresLab(delay, writeDelay, fault, verificationFault);
    try { await lab.#observer.connect(); return lab; }
    catch (error) { await lab.#pool.end(); throw error; }
  }
  diagnostics() {
    const snapshots = [...this.#leases].map(lease => lease.diagnostic(INTERNAL));
    return { capacity: MAX_WORKERS, occupied: this.#reserved, quarantined: this.#failedReservations + snapshots.filter(item => item.phase === "QUARANTINED").length,
      oldestOperationAgeSeconds: Math.min(86400, Math.max(0, ...snapshots.map(item => item.operationAgeSeconds))),
      retiredWorkers: snapshots.filter(item => item.retired).length,
      cancellation: { requested: snapshots.filter(item => item.cancellation !== "none").length, dispatchPending: snapshots.filter(item => item.cancellation === "pending").length, dispatchReturned: snapshots.filter(item => item.cancellation === "returned").length },
      verification: { confirmed: snapshots.filter(item => item.verification === "confirmed").length, pending: snapshots.filter(item => item.verification === "pending").length, unavailableOrRejected: snapshots.filter(item => item.verification === "rejected").length },
      workers: this.#pool.totalCount, idleWorkers: this.#pool.idleCount, waiting: this.#pool.waitingCount,
      cancelSockets: this.#cancelSockets.size, observerHealthy: this.#observerHealthy, closed: this.#closed };
  }
  async acquire(): Promise<ExclusiveLease> {
    if (this.#closed || !this.#observerHealthy) throw new Error("Lab unavailable");
    if (this.#reserved >= MAX_WORKERS) throw new LabBusy("Lab capacity exhausted");
    this.#reserved++;
    const pending = this.#acquireReserved();
    this.#pending.add(pending);
    try { return await pending; } finally { this.#pending.delete(pending); }
  }
  async #acquireReserved(): Promise<ExclusiveLease> {
    let worker: Worker | undefined;
    let setupBroken = false;
    const onSetupError = () => { setupBroken = true; };
    try {
      worker = await this.#pool.connect() as Worker;
      this.#setupWorkers.add(worker);
      worker.on("error", onSetupError);
      if (this.#closed) throw new Error("Lab closing");
      // Worker is checked out before any operation-specific setup. This value
      // is random test data, not a user, query parameter or customer identity.
      const generation = randomUUID().replaceAll("-", "");
      const label = `jata_lab_${generation}`;
      await worker.query("SELECT set_config('application_name', $1, false)", [label]);
      const info = (await worker.query<{ pid: number; backend_start: string; server_start: string; database_name: string }>(
        "SELECT pg_backend_pid() AS pid, backend_start::text AS backend_start, pg_postmaster_start_time()::text AS server_start, current_database() AS database_name FROM pg_stat_activity WHERE pid=pg_backend_pid()",
      )).rows[0];
      if (!info || worker.processID !== info.pid || !Number.isInteger(worker.secretKey)) throw new Error("Worker identity unavailable");
      const identity: Identity = { generation, label, pid: info.pid, backendStart: info.backend_start, serverStart: info.server_start, database: info.database_name };
      const observed = await this.observe(identity, INTERNAL);
      if (this.#closed || setupBroken || !observed || observed.state !== "idle") throw new Error("Observer identity mismatch");
      const lease = new ExclusiveLease(this, worker, identity, worker.secretKey!);
      worker.removeListener("error", onSetupError);
      this.#setupWorkers.delete(worker);
      this.#leases.add(lease);
      return lease;
    } catch (error) {
      // Setup failure is ambiguous. Discard the socket, but never return this
      // reservation to lab capacity before shutdown.
      if (worker) { worker.release(true); worker.removeListener("error", onSetupError); this.#setupWorkers.delete(worker); }
      this.#failedReservations++;
      throw error;
    }
  }
  async observe(identity: Identity, permit: symbol, verification = false): Promise<Observation | undefined> {
    if (permit !== INTERNAL || this.#closed || !this.#observerHealthy) return undefined;
    try {
      const rows = (await this.#observer.query<Observation>(
        "SELECT pid, backend_start::text AS backend_start, pg_postmaster_start_time()::text AS server_start, current_database() AS database_name, application_name, state, query FROM pg_stat_activity WHERE pid=$1 AND datname=current_database()",
        [identity.pid],
      )).rows;
      const row = rows[0];
      // Test-only synthetic observation corruption; never changes server state.
      if (verification && row) {
        if (this.#verificationFault === "backend-start") row.backend_start = "mismatched";
        if (this.#verificationFault === "label") row.application_name = "mismatched";
        if (this.#verificationFault === "query") row.query = "unrelated";
        if (this.#verificationFault === "state") row.state = "idle in transaction";
      }
      if (this.#closed || !this.#observerHealthy || rows.length !== 1 || !row || !matchesLabIdentity(identity, row)) return undefined;
      return row;
    } catch { this.#observerHealthy = false; return undefined; }
  }
  // pg 8.16 has no documented promise-based per-query cancel API. The lab
  // sends PostgreSQL's 16-byte CancelRequest to the fixed local direct server,
  // using the checked-out client's backend key. Socket closure is NOT an ack.
  async sendCancel(lease: ExclusiveLease, pid: number, key: number, permit: symbol): Promise<boolean> {
    if (permit !== INTERNAL || this.#closed || !this.#leases.has(lease) || lease.phase !== "CANCELLATION_REQUESTED") return false;
    const sent = await new Promise<boolean>(resolve => {
      const socket = createConnection({ host: "127.0.0.1", port: 5432 });
      this.#cancelSockets.add(socket);
      let wrote = false, failed = false;
      let writeTimer: ReturnType<typeof setTimeout> | undefined;
      socket.setTimeout(1500, () => { failed = true; socket.destroy(); });
      socket.on("error", () => { failed = true; });
      socket.once("connect", () => {
        if (this.#cancelFault === "drop") { failed = true; socket.destroy(); return; }
        const send = () => {
          if (socket.destroyed || this.#closed) return;
          const packet = Buffer.alloc(16);
          packet.writeInt32BE(16, 0); packet.writeInt32BE(80877102, 4);
          packet.writeInt32BE(pid, 8); packet.writeInt32BE(this.#cancelFault === "wrong-key" ? key ^ 1 : key, 12);
          socket.write(packet, () => { wrote = true; });
        };
        if (this.#cancelWriteDelayMs) writeTimer = setTimeout(send, this.#cancelWriteDelayMs);
        else send();
      });
      socket.once("close", () => { if (writeTimer) clearTimeout(writeTimer); this.#cancelSockets.delete(socket); resolve(wrote && !failed); });
    });
    if (this.#cancelDispatchDelayMs) await DELAY(this.#cancelDispatchDelayMs);
    return sent;
  }
  // Fault injection for disposable tests; an unavailable verifier never frees capacity.
  breakObserver() { this.#observerHealthy = false; this.#observer.connection.stream.destroy(); }
  complete(lease: ExclusiveLease, permit: symbol): boolean {
    if (permit !== INTERNAL || this.#closed || lease.phase !== "TERMINATED_CONFIRMED" || !this.#leases.delete(lease)) return false;
    this.#reserved--;
    return true;
  }
  shutdown(): Promise<void> {
    if (this.#shutdown) return this.#shutdown;
    this.#closed = true;
    this.#shutdown = this.#shutdownNow();
    return this.#shutdown;
  }
  async #shutdownNow() {
    for (const socket of this.#cancelSockets) socket.destroy();
    for (const worker of this.#setupWorkers) worker.connection.stream.destroy();
    this.#observer.connection.stream.destroy();
    // Pending acquisition/setup is bounded by the driver/observer timeouts;
    // destroying lab sockets accelerates shutdown, but is not remote proof.
    await Promise.allSettled([...this.#pending]);
    for (const lease of this.#leases) lease.shutdown(INTERNAL);
    await this.#pool.end();
    await this.#observer.end().catch(() => {});
    // Do not claim remote termination or reset the quarantine ledger.
  }
}

export class ExclusiveLease {
  readonly identity: Readonly<Identity>;
  readonly #owner: ExclusivePostgresLab;
  readonly #worker: Worker;
  readonly #key: number;
  #phase: Phase = "CONNECTION_ACQUIRED";
  #sql = "";
  #outcome?: Outcome;
  #work?: Promise<Outcome>;
  #cancel?: Promise<boolean>;
  #cancelDone = false;
  #broken = false;
  #checking = false;
  #released = false;
  #poolRetired = false;
  #startedAt?: number;
  #verification: "pending" | "confirmed" | "rejected" = "pending";
  readonly #onError = () => { this.#broken = true; if (!this.#released) { this.#verification = "rejected"; this.#phase = "QUARANTINED"; } };
  constructor(owner: ExclusivePostgresLab, worker: Worker, identity: Identity, key: number) {
    this.#owner = owner; this.#worker = worker; this.#key = key;
    this.identity = Object.freeze({ ...identity });
    worker.on("error", this.#onError);
  }
  get phase(): Phase { return this.#phase; }
  diagnostic(permit: symbol) {
    if (permit !== INTERNAL) throw new Error("Internal diagnostic only");
    return { phase: this.#phase, operationAgeSeconds: this.#startedAt === undefined ? 0 : Math.max(0, Math.floor((Date.now() - this.#startedAt) / 1000)), retired: this.#poolRetired,
      cancellation: !this.#cancel ? "none" : this.#cancelDone ? "returned" : "pending", verification: this.#verification };
  }
  start(kind: "sleep" | "error", seconds = 0): Promise<Outcome> {
    if (this.#phase !== "CONNECTION_ACQUIRED") throw new Error("Operation already started");
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 5) throw new Error("Invalid sleep");
    this.#phase = "OPERATION_STARTED";
    this.#startedAt = Date.now();
    this.#sql = kind === "sleep" ? `SELECT pg_sleep($1) /* jata_${this.identity.generation} */` : `SELECT 1/0 /* jata_${this.identity.generation} */`;
    this.#work = this.#worker.query(this.#sql, kind === "sleep" ? [seconds] : []).then(
      () => ({ kind: "success" as const }),
      error => error instanceof DatabaseError && error.severity === "ERROR" && typeof error.code === "string"
        ? { kind: "server-error" as const, code: error.code }
        : { kind: "ambiguous" as const },
    ).then(outcome => {
      this.#outcome = outcome;
      if (!this.#released && this.#phase !== "QUARANTINED") {
        if (this.#broken || outcome.kind === "ambiguous") { this.#verification = "rejected"; this.#phase = "QUARANTINED"; }
        else this.#phase = "TERMINATION_PENDING";
      }
      return outcome;
    });
    return this.#work;
  }
  cancel(generation: string): Promise<boolean> {
    if (generation !== this.identity.generation || this.#released || this.#phase === "QUARANTINED") return Promise.resolve(false);
    if (this.#cancel) return this.#cancel; // Never send twice.
    if (this.#phase !== "OPERATION_STARTED" || this.#outcome) return Promise.resolve(false);
    this.#phase = "CANCELLATION_REQUESTED";
    this.#cancel = this.#owner.sendCancel(this, this.identity.pid, this.#key, INTERNAL).then(sent => {
      this.#cancelDone = true;
      if (!sent && !this.#released) { this.#verification = "rejected"; this.#phase = "QUARANTINED"; }
      return sent;
    });
    return this.#cancel;
  }
  async verify(generation: string): Promise<boolean> {
    if (generation !== this.identity.generation || this.#released || this.#checking || this.#broken || this.#phase !== "TERMINATION_PENDING" || !this.#outcome) return false;
    if (this.#cancel && !this.#cancelDone) return false;
    // A 57014 can be caused by another cancel source. The wire protocol
    // does not acknowledge which request was delivered or when; a pending
    // signal could reach the next generation. Never reuse after any cancel.
    if (this.#cancel || (this.#outcome.kind === "server-error" && this.#outcome.code === "57014")) {
      this.#verification = "rejected"; this.#phase = "QUARANTINED"; return false;
    }
    this.#checking = true;
    try {
      const row = await this.#owner.observe(this.identity, INTERNAL, true);
      if (this.#broken || this.#phase !== "TERMINATION_PENDING" || !row || row.query !== this.#sql) {
        this.#verification = "rejected"; this.#phase = "QUARANTINED"; return false;
      }
      // A PostgreSQL error can reach the driver before ReadyForQuery; an
      // active matching statement is pending, never a reason to release.
      if (row.state === "active") return false;
      if (row.state !== "idle") { this.#verification = "rejected"; this.#phase = "QUARANTINED"; return false; }
      this.#verification = "confirmed";
      this.#phase = "TERMINATED_CONFIRMED";
      return true;
    } finally { this.#checking = false; }
  }
  release(generation: string): boolean {
    if (generation !== this.identity.generation || this.#released || this.#phase !== "TERMINATED_CONFIRMED" || this.#broken) return false;
    if (!this.#owner.complete(this, INTERNAL)) return false;
    this.#released = true;
    this.#phase = "CONNECTION_REUSABLE";
    this.#worker.removeListener("error", this.#onError);
    this.#worker.release();
    return true;
  }
  // Disposable-only retirement experiment: discard the local pool client,
  // but retain the reservation forever. This is NOT remote termination proof.
  retireConnection(generation: string): boolean {
    if (generation !== this.identity.generation || this.#released || this.#poolRetired || !this.#cancel) return false;
    this.#broken = true; this.#verification = "rejected"; this.#phase = "QUARANTINED";
    this.#poolRetired = true;
    this.#worker.release(true);
    this.#worker.removeListener("error", this.#onError);
    return true;
  }
  // Fault injection is available only in this hard-gated disposable lab.
  breakConnection() { if (!this.#released && !this.#poolRetired) { this.#broken = true; this.#verification = "rejected"; this.#phase = "QUARANTINED"; this.#worker.connection.stream.destroy(); } }
  shutdown(permit: symbol) { if (permit === INTERNAL && !this.#released) { this.#broken = true; this.#verification = "rejected"; this.#phase = "QUARANTINED"; this.#released = true; if (!this.#poolRetired) { this.#poolRetired = true; this.#worker.release(true); this.#worker.removeListener("error", this.#onError); } } }
}
