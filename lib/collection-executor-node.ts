import { Client } from "pg";

// DISPOSABLE LAB ARCHITECTURE. Not imported by any application code.
//
// Collection execution executor: one exclusively owned backend per protected
// operation, with cancellation *avoidance* instead of cancellation.
//
// The design rests on two measured distinctions (see the cancellation section of
// docs/COLLECTION_CONNECTION_OWNERSHIP.md):
//
//   1. A client CancelRequest names only (backend pid, secret key). The server
//      never acknowledges it, so a request that arrives after the next command is
//      read cancels *that* command. There is no way to prove delivery.
//   2. A server-armed `statement_timeout` is scheduled inside the backend. When it
//      fires there is no external packet to be late, no packet to be misattributed,
//      and no residue on the next statement.
//
// So the executor never sends a cancel. A caller that runs out of patience
// *abandons* its result; the database reaches its own terminal boundary; and only
// then is the connection returned to service. If the backend cannot be proven to
// have reached that boundary, it is retired - never reused.

export type ExecutorState =
  | "CREATED"
  | "ADMITTED"
  | "OWNED"
  | "EXECUTING"
  | "CALLER_ABANDONED"
  | "TERMINAL_VERIFIED"
  | "RETIRED";

/** Authoritative events. Only these may advance the lifecycle. */
export type ExecutorEvent =
  | "admitted"            // a reservation was granted by the local limiter
  | "owned"               // a backend was checked out and exclusively bound
  | "executing"           // the protected statement was sent
  | "callerGaveUp"        // the caller stopped waiting; no database cancel sent
  | "serverTerminal"      // observed server-side: backend idle, session owned
  | "retired";            // backend terminated and verified absent

const LEGAL: Record<ExecutorState, ExecutorState[]> = {
  CREATED: ["ADMITTED"],
  ADMITTED: ["OWNED"],
  OWNED: ["EXECUTING"],
  EXECUTING: ["TERMINAL_VERIFIED", "CALLER_ABANDONED", "RETIRED"],
  // Abandonment is *not* terminal: the database may still be running the work.
  CALLER_ABANDONED: ["TERMINAL_VERIFIED", "RETIRED"],
  TERMINAL_VERIFIED: [],
  RETIRED: [],
};

export class IllegalTransition extends Error {
  constructor(readonly from: ExecutorState, readonly to: ExecutorState) {
    super(`executor: illegal transition ${from} -> ${to}`);
  }
}
/** Parses the text PostgreSQL reports for a timeout GUC. Returns null if unknown. */
export function parseDeadline(value: string): number | null {
  const match = /^([0-9]+)(ms|s|min)?$/.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2] ?? "ms";
  return unit === "s" ? amount * 1000 : unit === "min" ? amount * 60000 : amount;
}

export class ExecutorCapacityExhausted extends Error {}
export class ExecutorRetired extends Error {}

/**
 * The server's own statement about transaction state.
 *
 * Every PostgreSQL command ends with a ReadyForQuery message whose status byte
 * is one of 'I' (no transaction), 'T' (in a transaction) or 'E' (failed
 * transaction). It is produced by the backend as part of the wire protocol, so
 * no SQL the workload can run changes it, and node-postgres resolves the query
 * promise only after receiving it. That makes it a stronger terminal signal than
 * polling pg_stat_activity from another session: it cannot be stale, cannot be
 * hidden by a missing pg_monitor grant, and cannot be forged.
 */
export type ReadyStatus = "I" | "T" | "E";

/** Tracks the last ReadyForQuery status byte seen on a connection. */
class ReadyObserver {
  last: ReadyStatus | null = null;
  /** Number of ReadyForQuery messages the server has sent on this socket. */
  sequence = 0;
  private pending = Buffer.alloc(0);
  constructor(stream: NodeJS.ReadableStream & { on: (event: "data", cb: (chunk: Buffer) => void) => void }) {
    stream.on("data", (chunk: Buffer) => this.feed(chunk));
  }
  private feed(chunk: Buffer) {
    this.pending = Buffer.concat([this.pending, chunk]);
    let index = 0;
    while (index + 5 <= this.pending.length) {
      const type = this.pending[index];
      const length = this.pending.readInt32BE(index + 1);
      if (length < 4 || index + 1 + length > this.pending.length) break;
      // 'Z' = ReadyForQuery; its payload is a single status byte.
      if (type === 0x5a && length >= 5) {
        const status = String.fromCharCode(this.pending[index + 5]);
        this.sequence += 1;
        // A malformed or unexpected status byte must not leave the PREVIOUS status
        // in place, or a truncated/corrupt frame would be indistinguishable from a
        // real terminal. Any unrecognised byte clears the observation.
        this.last = status === "I" || status === "T" || status === "E" ? status : null;
      }
      index += 1 + length;
    }
    this.pending = this.pending.subarray(index);
  }
}

export type AuditRecord = {
  operationId: string;
  tenantId: string;
  generation: string;
  slot: number;
  pid: number | null;
  backendStart: string | null;
  states: ExecutorState[];
  callerOutcome: "completed" | "abandoned" | "failed";
  serverTerminalMs: number | null;
  error?: string;
};

export type ExecutorOptions = {
  connectionString: string;
  /**
   * Separate identity for the verification connection.
   *
   * Terminal evidence must be recorded by a party that is NOT the workload: the
   * workload is the thing being observed. When omitted, verification falls back to
   * the workload connection string, which is only safe in a disposable lab where the
   * database itself still refuses evidence from anyone but the verifier role.
   */
  verifierConnectionString?: string;
  /** Schema holding the durable execution journal (lab fixture). */
  journalSchema?: string;
  /** Stable id for this executor instance, recorded with every attempt. */
  instanceId?: string;
  /** Hard server-side ceiling per operation. Never replaced by a client timer. */
  statementTimeoutMs: number;
  /** How long a caller waits before abandoning. Must be < statementTimeoutMs. */
  callerPatienceMs: number;
  capacity: number;
  onAudit?: (record: AuditRecord) => void;
};

type Reservation = { operationId: string; tenantId: string };

/**
 * Bounded, exclusively owned execution over a fixed number of connections.
 *
 * Capacity is a hard bound: when every reservation is held, admission is refused
 * rather than queued. A released reservation is returned only after the backend
 * has been observed at a server terminal boundary.
 */
export class CollectionExecutor {
  private readonly free: Client[] = [];
  private readonly inUse = new Set<Client>();
  /**
   * Independent verifier connection. It never executes protected work; it exists
   * so the release decision is taken by a session that is not the operation
   * under judgement, and so a backend can be retired out-of-band.
   */
  private verifier: Client | null = null;
  /** Count of backends retired without a positive terminal verdict. */
  private quarantined = 0;
  /**
   * Release gate. Every path that could hand a connection back to service takes
   * this promise first, so shutdown can freeze all releases and then drain them
   * instead of closing connections out from under an in-flight verification.
   */
  private releaseGate: Promise<void> = Promise.resolve();
  private gateRelease: (() => void) | null = null;
  private readonly reservations = new Set<Reservation>();
  private poisoned = false;
  private seq = 0;

  constructor(private readonly options: ExecutorOptions) {}

  get capacity() { return this.options.capacity; }
  /** Operations currently holding a reservation (in flight). */
  get occupied() { return this.reservations.size; }
  /** Backends the database has declared releasable and that are idle in the pool. */
  get available() { return this.free.length; }
  /** Backends this instance has permanently retired without a release verdict. */
  get quarantinedBackends() { return this.quarantined; }
  get retiredReason() { return this.poisoned ? "backend terminal state unverified" : null; }

  /**
   * Capacity accounting, in the only terms that are verifiable.
   *
   * `available` and `quarantined` are measured from the actual pool, never inferred:
   * a backend is only in `available` after `release_decision` returned permitted, and
   * a backend that could not be verified is in `quarantined` and appears nowhere else.
   * `retired` counts backends this instance gave up on (quarantined) plus any backend
   * still held by an in-flight operation that has not yet been verified - the latter
   * is deliberately reported as `unverifiedInFlight`, not as recovered capacity.
   */
  get slots() {
    const accounted = this.free.length + this.occupied + this.quarantined;
    return {
      configured: this.options.capacity,
      healthyAvailable: this.free.length,
      inFlight: this.occupied,
      quarantined: this.quarantined,
      retired: this.quarantined,
      unverifiedInFlight: this.occupied,
      // A backend is never counted twice; anything unexplained is surfaced rather
      // than hidden, so an accounting bug cannot masquerade as healthy capacity.
      unexplained: this.options.capacity - accounted,
      retiredInstance: this.poisoned,
    };
  }

  /**
   * Records that an attempt started, on its own connection and outside the
   * protected transaction, so a worker crash leaves a durable trace.
   */
  private async journalStart(operationId: string, tenantId: string, slot: number, generation: string, identity: { pid: number; start: string } | null) {
    const schema = this.options.journalSchema;
    if (!schema) return;
    const journal = new Client({ connectionString: this.options.connectionString, connectionTimeoutMillis: 2000 });
    journal.on("error", () => {});
    await journal.connect();
    try {
      await journal.query(
        `INSERT INTO ${schema}.exec_record (operation_id, tenant_id, slot, generation, phase, backend_pid, backend_start, instance)
         VALUES ($1,$2,$3,$4,'started',$5,$6,$7)
         ON CONFLICT (operation_id) DO UPDATE SET phase = 'started', attempts = exec_record.attempts + 1, updated_at = clock_timestamp()`,
        [operationId, tenantId, slot, generation, identity?.pid ?? null, identity?.start ?? null,
         this.options.instanceId ?? "executor"]);
    } finally { await this.closeQuietly(journal); }
  }

  private async journalPhase(operationId: string, phase: "terminal" | "abandoned" | "retired") {
    const schema = this.options.journalSchema;
    if (!schema) return;
    const journal = new Client({ connectionString: this.options.connectionString, connectionTimeoutMillis: 2000 });
    journal.on("error", () => {});
    await journal.connect();
    try {
      await journal.query(
        `UPDATE ${schema}.exec_record SET phase = $2, updated_at = clock_timestamp() WHERE operation_id = $1`,
        [operationId, phase]);
    } finally { await this.closeQuietly(journal); }
  }

  /**
   * Crash recovery: attempts still marked 'started' whose backend no longer
   * exists are provably over (the session is gone), so they are closed as
   * 'abandoned'. An attempt whose backend is still alive is left alone - a live
   * session may still be executing and must never be reported as recovered.
   */
  async recover(): Promise<{ abandoned: string[]; stillLive: string[] }> {
    const schema = this.options.journalSchema;
    if (!schema) return { abandoned: [], stillLive: [] };
    const journal = new Client({ connectionString: this.options.connectionString, connectionTimeoutMillis: 2000 });
    journal.on("error", () => {});
    await journal.connect();
    try {
      const rows = (await journal.query<{ operation_id: string; backend_pid: number | null; alive: boolean }>(
        `SELECT r.operation_id, r.backend_pid,
                EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.pid = r.backend_pid) AS alive
           FROM ${schema}.exec_record r WHERE r.phase = 'started'`)).rows;
      const abandoned: string[] = [], stillLive: string[] = [];
      for (const row of rows) {
        if (row.alive) { stillLive.push(row.operation_id); continue; }
        await journal.query(
          `UPDATE ${schema}.exec_record SET phase = 'abandoned', updated_at = clock_timestamp() WHERE operation_id = $1`,
          [row.operation_id]);
        abandoned.push(row.operation_id);
      }
      return { abandoned, stillLive };
    } finally { await this.closeQuietly(journal); }
  }

  /** Waits for any shutdown freeze before touching the free list. */
  private async passGate(): Promise<void> {
    await this.releaseGate;
  }

  /** Opens the independent verifier connection. */
  private async openVerifier(): Promise<Client> {
    const client = new Client({
      connectionString: this.options.verifierConnectionString ?? this.options.connectionString,
      connectionTimeoutMillis: 2000,
    });
    client.on("error", () => {});
    await client.connect();
    return client;
  }

  /** Opens exactly `capacity` connections. One per protected operation slot. */
  async start(): Promise<void> {
    if (this.poisoned) throw new ExecutorRetired("executor retired");
    if (!this.verifier) this.verifier = await this.openVerifier();
    for (let index = 0; index < this.options.capacity; index++) {
      this.free.push(await this.connect());
    }
  }

  private async connect(): Promise<Client> {
    if (!(this.options.statementTimeoutMs > 0)) {
      throw new Error("executor: refusing to open a connection with no execution deadline");
    }
    const client = new Client({
      connectionString: this.options.connectionString,
      connectionTimeoutMillis: 2000,
      // Deliberately NO query_timeout: that is a client-side read deadline whose
      // expiry leaves the statement running on the server. Timing out is the
      // database's job, not the driver's.
      statement_timeout: this.options.statementTimeoutMs,
    });
    client.on("error", () => {});
    (client as Client & { readyObserver?: ReadyObserver }).readyObserver = new ReadyObserver(
      client.connection.stream as unknown as NodeJS.ReadableStream & { on: (e: "data", cb: (c: Buffer) => void) => void });
    await client.connect();
    // The driver default is not a guarantee: the role may carry a different
    // setting, and a workload that can run SET statement_timeout = 0 can remove
    // its own deadline (measured). Assert what is actually armed, each time.
    const armed = await client.query<{ v: string }>("SELECT current_setting('statement_timeout') AS v");
    const ms = parseDeadline(armed.rows[0].v);
    if (ms === null || ms <= 0 || ms > this.options.statementTimeoutMs) {
      await this.closeQuietly(client);
      throw new Error(`executor: execution deadline not armed as required (armed: ${armed.rows[0].v})`);
    }
    return client;
  }

  /**
   * Runs one protected operation. The caller may stop waiting; the database work
   * is never cancelled and the connection is never handed on before the server
   * has reached a terminal boundary.
   */
  async execute<T>(
    tenantId: string,
    generation: string,
    slot: number,
    work: (query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>) => Promise<T>,
    /** Schema holding the tenant-aware claim. Qualified so search_path cannot matter. */
    schema: string,
  ): Promise<T> {
    if (this.poisoned) throw new ExecutorRetired("executor retired");
    if (this.reservations.size >= this.options.capacity) {
      throw new ExecutorCapacityExhausted(`capacity ${this.options.capacity} exhausted`);
    }
    const client = this.free.pop();
    if (!client) throw new ExecutorCapacityExhausted(`capacity ${this.options.capacity} exhausted`);
    const reservation: Reservation = { operationId: `${tenantId}:${this.seq++}`, tenantId };
    this.reservations.add(reservation);
    this.inUse.add(client);
    const states: ExecutorState[] = ["CREATED"];
    const advance = (to: ExecutorState) => {
      const legal = LEGAL[states[states.length - 1]];
      if (!legal.includes(to)) throw new IllegalTransition(states[states.length - 1], to);
      states.push(to);
    };

    const internal = client as Client & { processID: number; secretKey: number };
    let backendStart: string | null = null;
    let serverTerminalMs: number | null = null;
    let epoch = 0;
    let releaseGranted = false;
    let retireThisBackend = false;
    // Set only once this operation actually claimed the slot. Before that point
    // the backend has no holder, ran no protected work, and is provably untouched.
    let claimed = false;
    let callerOutcome: AuditRecord["callerOutcome"] = "failed";
    let error: string | undefined;

    try {
      advance("ADMITTED");
      // Exclusive ownership: while this operation runs, this Client object is in
      // `inUse` and cannot be handed to any other operation by this executor.
      advance("OWNED");
      const identity = await client.query<{ pid: number; start: string }>(
        "SELECT pg_backend_pid() AS pid, backend_start::text AS start FROM pg_stat_activity WHERE pid = pg_backend_pid()");
      backendStart = identity.rows[0].start;
      // Durable trace of the attempt, written outside the protected transaction.
      await this.journalStart(reservation.operationId, tenantId, slot, generation,
        { pid: identity.rows[0].pid, start: backendStart }).catch(() => {});
      if (identity.rows[0].pid !== internal.processID) {
        throw new Error("executor: backend identity mismatch");
      }

      // The claim and the protected work share one transaction on this backend.
      await client.query("BEGIN");
      // Generation-bound claim: the database consumes the generation exactly once,
      // so a replayed or stale generation is refused here rather than trusted.
      // This also enforces the deadline policy before any protected work starts.
      await client.query(`SELECT ${schema}.claim_generation($1, $2, $3)`, [slot, generation, tenantId]);
      claimed = true;
      // The claim bumped the holder epoch; evidence recorded later must carry it,
      // otherwise an older verdict could release a newer holder.
      epoch = (await client.query<{ epoch: number }>(
        `SELECT ${schema}.current_holder_epoch($1) AS epoch`, [slot])).rows[0]?.epoch ?? 0;
      advance("EXECUTING");
      const started = Date.now();

      const workPromise = work(async (sql, params) => client.query(sql, params as never[]));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const patience = new Promise<"abandoned">(resolve => {
        timer = setTimeout(() => resolve("abandoned"), this.options.callerPatienceMs);
      });
      let settled: T | "abandoned";
      try {
        settled = await Promise.race([workPromise, patience]);
      } finally {
        clearTimeout(timer);
      }

      if (settled === "abandoned") {
        // The caller stops waiting. We do NOT send a CancelRequest and we do NOT
        // close the socket: closing would make the server-side fate unobservable.
        advance("CALLER_ABANDONED");
        callerOutcome = "abandoned";
        // Draining the abandoned work is what makes the server observable. It
        // ends either by finishing naturally or by the server-armed timeout
        // (57014) - both are server facts, neither needs a client packet.
        const drained = await workPromise.then(() => "finished", (error: { code?: string }) => error?.code ?? "failed");
        // The transaction left by an abandoned operation must be closed by us:
        // a server-side timeout only aborts it ("idle in transaction aborted"),
        // it never leaves the session idle and reusable.
        if (drained === "57014") {
          await client.query("ROLLBACK").catch(() => {});
        } else if (drained === "finished") {
          // The work completed after the caller left; commit it so the protected
          // read is not silently lost, still on the same owned backend.
          await client.query("COMMIT").catch(() => {});
        } else {
          await client.query("ROLLBACK").catch(() => {});
        }
      } else {
        // Commit is part of the operation, still on the owned backend.
        await client.query("COMMIT");
        callerOutcome = "completed";
      }

      // Terminal + release protocol: in-band server status, durable evidence
      // bound to this generation and epoch, then a database-serialized decision.
      const verdict = await this.verifyAndRelease(client, this.verifier, slot, generation, epoch, schema);
      // Measured from when the operation began, so a caller that left early still
      // reports how long the DATABASE took to reach its terminal boundary - not
      // how long our verification round trip took.
      serverTerminalMs = Date.now() - started;
      if (verdict.released) {
        releaseGranted = true;
        advance("TERMINAL_VERIFIED");
        return settled as T;
      }
      // Not provably terminal, not releasable, or quarantined. THIS BACKEND is
      // retired out-of-band and is never reused. The executor itself stays usable
      // with one fewer backend: poisoning it for a single unverified operation
      // would convert a contained fault into a total outage, which is not what
      // fail-closed means. Only losing every backend retires the executor.
      advance("RETIRED");
      retireThisBackend = true;
      this.quarantined += 1;
      throw new ExecutorRetired(`backend not releasable (${verdict.reason}); backend quarantined`);
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
      // A failed operation leaves the transaction open; roll back on the owned
      // backend and re-verify before returning it.
      await client.query("ROLLBACK").catch(() => {});
      if (states[states.length - 1] !== "RETIRED" && !claimed) {
        // Refused before acquiring authority: no protected work ran on this
        // backend and no holder exists, so there is nothing to verify. Releasing
        // it is not an assumption about the server; it is the absence of a claim.
        releaseGranted = true;
        states.push("TERMINAL_VERIFIED");
      } else if (states[states.length - 1] !== "RETIRED") {
        const verdict = await this.verifyAndRelease(client, this.verifier, slot, generation, epoch, schema)
          .catch(() => ({ released: false, reason: "verification failed", status: null }));
        if (!verdict.released) {
          states.push("RETIRED");
          retireThisBackend = true;
          this.quarantined += 1;
          error = `${error ?? "failure"}; backend not releasable (${verdict.reason})`;
        } else {
          releaseGranted = true;
          states.push("TERMINAL_VERIFIED");
        }
      }
      throw caught;
    } finally {
      await this.passGate();
      this.inUse.delete(client);
      this.reservations.delete(reservation);
      // Only a backend the DATABASE declared releasable goes back to service, and
      // only if the instance is still running. A verification that completes while
      // shutdown is draining the pool must not publish its backend into a free list
      // that has already been emptied - measured leak: the operation finished just
      // after stop() cleared the pool, and its healthy backend became an orphan.
      const last = states[states.length - 1];
      if (last === "TERMINAL_VERIFIED" && releaseGranted && !retireThisBackend && !this.poisoned) {
        this.free.push(client);
      } else if (last === "TERMINAL_VERIFIED" && releaseGranted && !retireThisBackend) {
        // Verified releasable, but the executor is shutting down: close it cleanly
        // rather than terminating a healthy backend or leaking it.
        await this.closeQuietly(client);
      } else {
        // Out-of-band retirement: terminate/confirm absence BEFORE closing the
        // owned socket, so a still-running backend is never counted as capacity.
        await this.retireBackend(client, this.verifier).catch(() => this.closeQuietly(client));
      }
      if (this.options.journalSchema) {
        await this.journalPhase(reservation.operationId,
          states[states.length - 1] === "TERMINAL_VERIFIED" ? "terminal"
            : states[states.length - 1] === "RETIRED" ? "retired" : "abandoned").catch(() => {});
      }
      this.options.onAudit?.({
        operationId: reservation.operationId,
        tenantId, generation, slot,
        pid: internal.processID ?? null, backendStart, states, callerOutcome,
        serverTerminalMs, error,
      });
    }
  }

  /**
   * Terminal + release protocol.
   *
   * The previous version polled pg_stat_activity from an outside session and
   * treated a clean read as permission to reuse. That left two problems: the
   * observation could lag the real state (measured 1-3 ms after COMMIT), and a
   * role without pg_monitor reads the restricted columns as NULL, so "cannot
   * see" was indistinguishable from "finished".
   *
   * The protocol now has three steps, in order:
   *
   *  1. TERMINAL, in-band. The owning connection issues a trivial statement; the
   *     server's ReadyForQuery replies with the transaction status it is actually
   *     in. The client promise resolves only on that message, so when it returns
   *     we hold the backend's own statement about its state. No SQL the workload
   *     ran can change it, and missing evidence (no status seen) fails closed.
   *  2. EVIDENCE, durable and bound. The status is recorded against the exact
   *     generation + holder epoch. First verdict wins; it is never upgraded.
   *  3. RELEASE, serialized in the database. The decision is taken inside a
   *     transaction that locks the slot row, so it cannot interleave with a later
   *     claim, and a verdict for an older epoch cannot release a newer holder.
   *
   * Retirement of a connection that is NOT proven terminal happens over a
   * separate admin connection: the owned socket is only closed after the backend
   * is observably gone / terminated. Closing first would let the backend outlive
   * our view of it.
   */
  private async verifyAndRelease(
    client: Client,
    admin: Client | null,
    slot: number,
    generation: string,
    epoch: number,
    schema: string,
  ): Promise<{ released: boolean; reason: string; status: ReadyStatus | null }> {
    const observer = (client as Client & { readyObserver?: ReadyObserver }).readyObserver;
    observer!.last = null;
    // Ask for the server's own view. This costs one round trip and is the only
    // evidence that is both in-band and unforgeable.
    // `SELECT 1` produces exactly one CommandComplete, so the probe must advance the
    // ReadyForQuery sequence by exactly one. A truncated, missing, duplicated or
    // out-of-sync frame is therefore detectable instead of being read as "idle".
    const expectedSequence = observer!.sequence + 1;
    const probe = await client.query("SELECT 1 AS terminal_probe").then(() => true, () => false);
    const advanced = observer!.sequence === expectedSequence;
    const status = advanced ? observer!.last : null;
    if (!advanced) {
      return { released: false, reason: "ready status frame missing or out of sequence", status: null };
    }
    if (!probe || (status !== "I" && status !== "T" && status !== "E")) {
      // No trustworthy terminal: do not claim one, do not release.
      return { released: false, reason: "no server terminal status", status: status ?? null };
    }
    if (status !== "I") {
      // The backend still reports an open or failed transaction. Fail closed and
      // retire rather than risk handing a transactional backend to a new owner.
      return { released: false, reason: `backend reports transaction state ${status}`, status };
    }
    if (!admin) return { released: false, reason: "no independent verifier connection", status };
    const recorded = await admin.query(
      `SELECT ${schema}.record_terminal($1, $2, $3, $4)`,
      [generation, slot, epoch, status]).then(() => null, (e: Error) => e.message);
    if (recorded) return { released: false, reason: `evidence not recorded: ${recorded}`, status };
    // The verifier session needs EXECUTE on the decision function; the workload
    // role must not have it, so it is granted to the verifier identity only.
    // The decision is taken by the database, serialized against claims.
    await admin.query("BEGIN");
    try {
      const decision = await admin.query<{ permitted: boolean; reason: string }>(
        `SELECT permitted, reason FROM ${schema}.release_decision($1)`, [slot]);
      await admin.query("COMMIT");
      const row = decision.rows[0];
      return { released: row?.permitted === true, reason: row?.reason ?? "no decision", status };
    } catch (error) {
      await admin.query("ROLLBACK").catch(() => {});
      return { released: false, reason: `decision failed: ${(error as Error).message}`, status };
    }
  }

  /** Runs one statement on a short-lived admin connection (journal / evidence). */
  private async journalSql(sql: string, params: unknown[]): Promise<void> {
    if (!this.options.journalSchema) throw new Error("no journal schema configured");
    const conn = new Client({ connectionString: this.options.connectionString, connectionTimeoutMillis: 2000 });
    conn.on("error", () => {});
    await conn.connect();
    try { await conn.query(sql, params as never[]); } finally { await this.closeQuietly(conn); }
  }

  /**
   * Retires a backend that could not be proven terminal.
   *
   * The owned socket is NOT simply closed and forgotten: a closed socket leaves
   * the backend running until the server notices (measured ~4.7 s). Instead the
   * backend is terminated over an independent admin connection and its absence
   * is then confirmed, so the executor never counts a still-running statement as
   * recovered capacity.
   */
  private async retireBackend(client: Client, admin: Client | null): Promise<boolean> {
    const pid = (client as Client & { processID?: number }).processID;
    if (admin && typeof pid === "number") {
      await admin.query("SELECT pg_terminate_backend($1)", [pid]).catch(() => {});
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const present = await admin.query<{ present: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = $1) AS present", [pid])
          .then(r => r.rows[0].present, () => true); // unknown => assume present
        if (!present) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    await this.closeQuietly(client);
    return true;
  }

  /**
   * Closes a driver connection without ever letting a socket write surface.
   *
   * Measured in CI: terminating a backend whose client is mid-write produced an
   * unhandled `EPIPE` (`write EPIPE`), because node-postgres writes on a socket the
   * server has just closed. That is an expected consequence of retiring a backend, not
   * a defect in the operation, so the close is forced quiet: the client's own error
   * stream is already handled, and `end()` is guarded on both success and failure.
   */
  private async closeQuietly(client: Client): Promise<void> {
    try {
      const stream = (client as Client & { connection?: { stream?: NodeJS.WritableStream } }).connection?.stream;
      stream?.on?.("error", () => {});
      // `end()` performs a socket write; against an already-terminated backend that can
      // reject asynchronously. Await it with both rejection and exit-safety.
      await client.end().catch(() => {});
    } catch { /* a closed socket is the intended state */ }
  }

  /**
   * Closes every connection. Safe to call more than once.
   *
   * A connection is never closed out from under an in-flight verification: while
   * the gate is held, every release path parks, busy connections finish their own
   * retirement decision, and only idle connections are closed here. Busy ones are
   * closed by their own `finally` once the gate opens.
   */
  private stopping: Promise<void> | null = null;

  /**
   * Shuts the instance down. Idempotent: a second concurrent call awaits the first
   * rather than racing it, so a caller's cleanup cannot reopen or double-drain the
   * pool while an in-flight verification is still settling.
   */
  stop(): Promise<void> {
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  private async shutdown(): Promise<void> {
    this.poisoned = true;
    if (!this.gateRelease) {
      this.releaseGate = new Promise<void>(resolve => { this.gateRelease = resolve; });
    }
    const idle = [...this.free];
    this.free.length = 0;
    for (const client of idle) await this.closeQuietly(client);
    // Let in-flight operations observe the poison and retire themselves.
    const deadline = Date.now() + this.options.statementTimeoutMs + 5000;
    while (this.inUse.size > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    this.gateRelease?.();
    this.gateRelease = null;
    this.releaseGate = Promise.resolve();
    const leftovers = [...this.inUse];
    this.inUse.clear();
    for (const client of leftovers) await this.retireBackend(client, this.verifier).catch(() => {});
    // Drain anything that raced back into the pool between the two passes above.
    const raced = [...this.free];
    this.free.length = 0;
    for (const client of raced) await this.closeQuietly(client);
    if (this.verifier) await this.closeQuietly(this.verifier);
    this.verifier = null;
  }
}
