import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client, Pool, type PoolClient } from "pg";
import { PrismaClient } from "@/generated/prisma/client";

// Experimental non-cancellable Prisma adapter boundary. Never use in application code.
// The fixed URL is a gate, not proof that a loopback database is disposable.
const URL = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const MAX = 2;
const INTERNAL = Symbol("owned-prisma-lab");
type Phase = "ACQUIRED" | "EXECUTING" | "TERMINATION_PENDING" | "CONFIRMED" | "REUSABLE" | "QUARANTINED";
type Identity = { generation: string; label: string; pid: number; backendStart: string; serverStart: string; database: string };
type Row = { pid: number; application_name: string; backend_start: string; server_start: string; database_name: string; state: string; query: string };
type Worker = PoolClient & { connection: { stream: { destroy(): void } } };

export class OwnedAdapterBusy extends Error {}

/** Isolated resource budget: two workers and one observer, no cancel sockets. */
export class OwnedAdapterLab {
  readonly #pool = new Pool({ connectionString: URL, max: MAX, connectionTimeoutMillis: 1500, statement_timeout: 6500, query_timeout: 8000 });
  readonly #observer = new Client({ connectionString: URL, connectionTimeoutMillis: 1500, query_timeout: 2500 });
  readonly #leases = new Set<OwnedAdapterLease>();
  readonly #pending = new Set<Promise<OwnedAdapterLease>>();
  readonly #settingUp = new Set<Worker>();
  #reserved = 0;
  #failed = 0;
  #closed = false;
  #observerHealthy = true;
  #shutdown?: Promise<void>;
  private constructor() {
    this.#pool.on("error", () => {});
    this.#observer.on("error", () => { this.#observerHealthy = false; });
  }
  static async create() {
    if (process.env.JATA_FOODS_INTEGRATION !== "1" || process.env.DATABASE_URL !== URL) throw new Error("Exact disposable local database required");
    const lab = new OwnedAdapterLab();
    try { await lab.#observer.connect(); return lab; }
    catch (error) { await lab.#pool.end(); throw error; }
  }
  diagnostics() {
    return { capacity: MAX, occupied: this.#reserved, quarantined: this.#failed + [...this.#leases].filter(x => x.phase === "QUARANTINED").length,
      retired: [...this.#leases].filter(x => x.retired).length, workers: this.#pool.totalCount, idleWorkers: this.#pool.idleCount, waiting: this.#pool.waitingCount, observerHealthy: this.#observerHealthy, closed: this.#closed };
  }
  async acquire(): Promise<OwnedAdapterLease> {
    if (this.#closed || !this.#observerHealthy) throw new Error("Lab unavailable");
    if (this.#reserved >= MAX) throw new OwnedAdapterBusy("Lab capacity exhausted");
    this.#reserved++;
    const pending = this.#acquire(); this.#pending.add(pending);
    try { return await pending; } finally { this.#pending.delete(pending); }
  }
  async #acquire(): Promise<OwnedAdapterLease> {
    let worker: Worker | undefined; let broken = false;
    const onError = () => { broken = true; };
    try {
      worker = await this.#pool.connect() as Worker; this.#settingUp.add(worker); worker.on("error", onError);
      if (this.#closed) throw new Error("Lab closing");
      const generation = randomUUID().replaceAll("-", ""), label = `jata_owned_${generation}`;
      await worker.query("SELECT set_config('application_name', $1, false)", [label]);
      const info = (await worker.query<{ pid: number; backend_start: string; server_start: string; database_name: string }>(
        "SELECT pg_backend_pid() AS pid, backend_start::text AS backend_start, pg_postmaster_start_time()::text AS server_start, current_database() AS database_name FROM pg_stat_activity WHERE pid=pg_backend_pid()",
      )).rows[0];
      if (!info) throw new Error("Identity unavailable");
      const identity: Identity = { generation, label, pid: info.pid, backendStart: info.backend_start, serverStart: info.server_start, database: info.database_name };
      const row = await this.observe(identity, INTERNAL);
      if (this.#closed || broken || !row || row.state !== "idle") throw new Error("Observer mismatch");
      const lease = new OwnedAdapterLease(this, this.#pool, worker, identity);
      this.#leases.add(lease); this.#settingUp.delete(worker); worker.removeListener("error", onError);
      return lease;
    } catch (error) {
      if (worker) { worker.release(true); worker.removeListener("error", onError); this.#settingUp.delete(worker); }
      this.#failed++; throw error; // ambiguous setup consumes a reservation
    }
  }
  async observe(identity: Identity, permit: symbol): Promise<Row | undefined> {
    if (permit !== INTERNAL || this.#closed || !this.#observerHealthy) return undefined;
    try {
      const rows = (await this.#observer.query<Row>("SELECT pid, application_name, backend_start::text AS backend_start, pg_postmaster_start_time()::text AS server_start, current_database() AS database_name, state, query FROM pg_stat_activity WHERE pid=$1 AND datname=current_database()", [identity.pid])).rows;
      const row = rows[0];
      if (this.#closed || !this.#observerHealthy || rows.length !== 1 || !row || row.pid !== identity.pid || row.backend_start !== identity.backendStart || row.server_start !== identity.serverStart || row.database_name !== identity.database || row.application_name !== identity.label) return undefined;
      return row;
    } catch { this.#observerHealthy = false; return undefined; }
  }
  complete(lease: OwnedAdapterLease, permit: symbol): boolean {
    if (permit !== INTERNAL || this.#closed || lease.phase !== "CONFIRMED" || !this.#leases.delete(lease)) return false;
    this.#reserved--; return true;
  }
  breakObserver() { this.#observerHealthy = false; this.#observer.connection.stream.destroy(); }
  shutdown(): Promise<void> {
    if (this.#shutdown) return this.#shutdown;
    this.#closed = true;
    this.#shutdown = this.#shutdownNow(); return this.#shutdown;
  }
  async #shutdownNow() {
    this.#observer.connection.stream.destroy();
    for (const worker of this.#settingUp) worker.connection.stream.destroy();
    await Promise.allSettled([...this.#pending]);
    for (const lease of this.#leases) lease.shutdown(INTERNAL);
    await this.#pool.end(); await this.#observer.end().catch(() => {});
    // No claim about old remote work, no ledger reset or automatic recovery.
  }
}

export class OwnedAdapterLease {
  readonly identity: Readonly<Identity>;
  readonly #owner: OwnedAdapterLab;
  readonly #worker: Worker;
  readonly #facade: Pool;
  #phase: Phase = "ACQUIRED";
  #broken = false;
  #released = false;
  #retired = false;
  #sealed = false;
  #inflight = 0;
  #virtualTransactions = 0;
  #virtualReleases = 0;
  #checking = false;
  readonly #barrier: string;
  readonly #onError = () => { this.#broken = true; if (!this.#released) this.#phase = "QUARANTINED"; };
  constructor(owner: OwnedAdapterLab, pool: Pool, worker: Worker, identity: Identity) {
    this.#owner = owner; this.#worker = worker; this.identity = Object.freeze({ ...identity });
    this.#barrier = `SELECT 1 /* jata_barrier_${identity.generation} */`;
    worker.on("error", this.#onError);
    // PrismaPg accepts an external pg.Pool. This experiment intercepts its
    // pool/transaction access rather than wrapping a Prisma promise. The
    // proxy is intentionally version-dependent and NOT a supported adapter.
    const query = (...args: unknown[]) => this.#query(args);
    const virtualClient = new Proxy(worker, { get: (target, property) => {
      if (property === "query") return query;
      if (property === "release") return (error?: unknown) => { this.#virtualReleases++; if (error) this.#broken = true; };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    this.#facade = new Proxy(pool, { get: (target, property) => {
      if (property === "query") return query;
      if (property === "connect") return async () => {
        if (this.#sealed || this.#phase !== "EXECUTING" || this.#virtualTransactions) throw new Error("Transaction checkout rejected");
        this.#virtualTransactions++; return virtualClient;
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }
  get phase(): Phase { return this.#phase; }
  get retired(): boolean { return this.#retired; }
  get virtualReleases(): number { return this.#virtualReleases; }
  // Diagnostic contract for this one controlled operation, not an attestation
  // against out-of-band cancel packets or a durable production ledger.
  terminalRecord() {
    return { operation: `jata_owned_${this.identity.generation}`, generation: this.identity.generation,
      session: this.identity, barrier: this.#barrier, phase: this.#phase,
      execution: this.#phase === "CONFIRMED" || this.#phase === "REUSABLE" ? "independently-verified-idle-after-barrier" : "unverified",
      cancellation: "not-dispatched-by-lab" as const, externalDelayedCancellation: "unknown" as const,
      connection: this.#retired ? "retired-local-only" : this.#phase === "REUSABLE" ? "released" : "held" };
  }
  async #query(args: unknown[]): Promise<unknown> {
    if (this.#sealed || this.#phase !== "EXECUTING" || this.#broken || this.#inflight !== 0) throw new Error("Query fence rejected");
    this.#inflight++;
    try { return await Reflect.apply(this.#worker.query, this.#worker, args); }
    catch (error) { this.#broken = true; throw error; }
    finally { this.#inflight--; }
  }
  async run(seconds: number): Promise<boolean> {
    if (this.#phase !== "ACQUIRED" || !Number.isFinite(seconds) || seconds < 0 || seconds > 5) throw new Error("Invalid operation");
    this.#phase = "EXECUTING";
    const prisma = new PrismaClient({ adapter: new PrismaPg(this.#facade) });
    let ok = false;
    try {
      await prisma.$transaction(async tx => {
        await tx.product.findMany({ take: 1, select: { id: true } });
        await tx.$executeRawUnsafe(`SELECT pg_sleep(${seconds}) /* jata_owned_${this.identity.generation} */`);
      }, { timeout: 8000 });
      ok = true;
    } catch { this.#broken = true; }
    finally {
      // Fence all subsequent adapter sends before the terminal sentinel.
      this.#sealed = true;
      try { await prisma.$disconnect(); } catch { this.#broken = true; }
    }
    if (this.#released || this.#broken || !ok || this.#inflight || this.#virtualReleases !== 1) {
      if (!this.#released) this.#phase = "QUARANTINED";
      return false;
    }
    this.#phase = "TERMINATION_PENDING";
    try { await this.#worker.query(this.#barrier); }
    catch { this.#broken = true; if (!this.#released) this.#phase = "QUARANTINED"; return false; }
    return !this.#released && !this.#broken && this.#phase === "TERMINATION_PENDING";
  }
  async verify(generation: string): Promise<boolean> {
    if (generation !== this.identity.generation || this.#released || this.#broken || this.#checking || this.#phase !== "TERMINATION_PENDING" || !this.#sealed || this.#inflight) return false;
    this.#checking = true;
    try {
      const row = await this.#owner.observe(this.identity, INTERNAL);
      if (this.#released || this.#broken || this.#phase !== "TERMINATION_PENDING" || !row || row.query !== this.#barrier) { if (!this.#released) this.#phase = "QUARANTINED"; return false; }
      if (row.state === "active") return false;
      if (row.state !== "idle") { this.#phase = "QUARANTINED"; return false; }
      this.#phase = "CONFIRMED"; return true;
    } finally { this.#checking = false; }
  }
  release(generation: string): boolean {
    if (generation !== this.identity.generation || this.#released || this.#broken || this.#phase !== "CONFIRMED") return false;
    if (!this.#owner.complete(this, INTERNAL)) return false;
    this.#released = true; this.#phase = "REUSABLE";
    this.#worker.removeListener("error", this.#onError); this.#worker.release(); return true;
  }
  // Explicit test-only local retirement. It never restores the reservation or
  // proves that PostgreSQL stopped the old operation.
  retire(generation: string): boolean {
    if (generation !== this.identity.generation || this.#released || this.#retired || this.#phase !== "QUARANTINED") return false;
    this.#retired = true; this.#worker.release(true); this.#worker.removeListener("error", this.#onError); return true;
  }
  breakConnection() { if (!this.#released && !this.#retired) { this.#broken = true; this.#phase = "QUARANTINED"; this.#worker.connection.stream.destroy(); } }
  shutdown(permit: symbol) { if (permit === INTERNAL && !this.#released) { this.#broken = true; this.#phase = "QUARANTINED"; this.#released = true; if (!this.#retired) { this.#retired = true; this.#worker.release(true); this.#worker.removeListener("error", this.#onError); } } }
}
