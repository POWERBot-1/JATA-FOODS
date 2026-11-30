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
export class ExecutorCapacityExhausted extends Error {}
export class ExecutorRetired extends Error {}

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
  private readonly reservations = new Set<Reservation>();
  private poisoned = false;
  private seq = 0;

  constructor(private readonly options: ExecutorOptions) {}

  get capacity() { return this.options.capacity; }
  get occupied() { return this.reservations.size; }
  get available() { return this.options.capacity - this.reservations.size; }
  get retiredReason() { return this.poisoned ? "backend terminal state unverified" : null; }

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
    } finally { await journal.end().catch(() => {}); }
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
    } finally { await journal.end().catch(() => {}); }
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
    } finally { await journal.end().catch(() => {}); }
  }

  /** Opens exactly `capacity` connections. One per protected operation slot. */
  async start(): Promise<void> {
    for (let index = 0; index < this.options.capacity; index++) {
      this.free.push(await this.connect());
    }
  }

  private async connect(): Promise<Client> {
    const client = new Client({
      connectionString: this.options.connectionString,
      connectionTimeoutMillis: 2000,
      // Deliberately NO query_timeout: that is a client-side read deadline whose
      // expiry leaves the statement running on the server. Timing out is the
      // database's job, not the driver's.
      statement_timeout: this.options.statementTimeoutMs,
    });
    client.on("error", () => {});
    await client.connect();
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
      await client.query(`SELECT ${schema}.claim_tenant($1, $2, $3)`, [slot, generation, tenantId]);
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

      // Server terminal boundary, observed from an independent session.
      serverTerminalMs = await this.awaitServerTerminal(client, started);
      if (serverTerminalMs === null) {
        // Cannot prove the backend is finished with this operation.
        advance("RETIRED");
        this.poisoned = true;
        throw new ExecutorRetired("backend terminal state unverified; executor retired");
      }
      advance("TERMINAL_VERIFIED");
      return settled as T;
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
      // A failed operation leaves the transaction open; roll back on the owned
      // backend and re-verify before returning it.
      await client.query("ROLLBACK").catch(() => {});
      if (states[states.length - 1] !== "RETIRED") {
        const terminal = await this.awaitServerTerminal(client, Date.now()).catch(() => null);
        if (terminal === null) {
          states.push("RETIRED");
          this.poisoned = true;
          error = `${error ?? "failure"}; backend terminal state unverified`;
        } else {
          states.push("TERMINAL_VERIFIED");
        }
      }
      throw caught;
    } finally {
      this.inUse.delete(client);
      this.reservations.delete(reservation);
      // Only a verified terminal, non-poisoned backend goes back to service.
      const last = states[states.length - 1];
      if (last === "TERMINAL_VERIFIED" && !this.poisoned) {
        this.free.push(client);
      } else {
        await client.end().catch(() => {});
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
   * Waits until PostgreSQL itself reports this backend idle with no open
   * transaction, using a *separate* connection so the observation cannot be
   * confounded by the backend we are inspecting.
   *
   * Returns elapsed milliseconds, or null if the backend never reached that state
   * inside the ceiling. Null is the only outcome that justifies retirement.
   */
  private async awaitServerTerminal(client: Client, since: number): Promise<number | null> {
    const internal = client as Client & { processID: number };
    const observer = new Client({ connectionString: this.options.connectionString, connectionTimeoutMillis: 2000 });
    observer.on("error", () => {});
    await observer.connect();
    try {
      const deadline = since + this.options.statementTimeoutMs + 5000;
      while (Date.now() < deadline) {
        const row = (await observer.query<{ state: string | null; xact: string | null }>(
          "SELECT state, backend_xid::text AS xact FROM pg_stat_activity WHERE pid = $1",
          [internal.processID])).rows[0];
        if (!row) return Date.now() - since; // backend gone entirely: terminal
        if (row.state === "idle" && row.xact === null) return Date.now() - since;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      return null;
    } finally {
      await observer.end().catch(() => {});
    }
  }

  /** Closes every connection. Safe to call more than once. */
  async stop(): Promise<void> {
    const all = [...this.free, ...this.inUse];
    this.free.length = 0;
    this.inUse.clear();
    for (const client of all) await client.end().catch(() => {});
  }
}
