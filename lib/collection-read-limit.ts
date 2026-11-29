import { randomUUID } from "node:crypto";

/** Process-local admission, not distributed ownership or database cancellation. */
const LIMIT = 8;
const REPORT_MS = 60_000;
type Phase = "ACQUIRED" | "EXECUTING" | "TERMINATION_PENDING" | "QUARANTINED";
type Entry = { id: string; started: number; phase: Phase; databaseStarted: boolean; timedOut: boolean };
type State = { owner: string; next: bigint; entries: Map<string, Entry>; refused: number; timer?: ReturnType<typeof setTimeout>; reported: boolean; lastReport: number };
const root = globalThis as typeof globalThis & { jataCollectionOwnership?: State };
// One opaque owner per process; monotonic IDs are never reused within that owner.
// Neither identity is a PostgreSQL backend identity or a cross-process fence.
const state: State = root.jataCollectionOwnership ??= { owner: randomUUID(), next: 0n, entries: new Map(), refused: 0, reported: false, lastReport: 0 };

// Fixed-size aggregate only: no identity, query, URL, errors or connection data.
export function collectionReadDiagnostics() {
  const entries = [...state.entries.values()];
  return {
    capacity: LIMIT,
    occupied: entries.length,
    exhausted: entries.length >= LIMIT,
    refused: state.refused ?? 0,
    connectionOwnership: "unverified" as const,
    executing: entries.filter(entry => entry.phase === "EXECUTING").length,
    terminationPending: entries.filter(entry => entry.phase === "TERMINATION_PENDING").length,
    timedOut: entries.filter(entry => entry.timedOut).length,
    quarantined: entries.filter(entry => entry.phase === "QUARANTINED").length,
    oldestAgeSeconds: entries.length ? Math.min(86_400, Math.max(0, Math.floor((Date.now() - Math.min(...entries.map(entry => entry.started))) / 1000))) : 0,
    cancellation: "not-implemented" as const,
    verification: "not-available" as const,
  };
}
function report(event: "occupied" | "recovered") {
  state.lastReport = Date.now();
  state.reported = event === "occupied";
  console.warn("[collection-read-capacity]", JSON.stringify({ event, ...collectionReadDiagnostics() }));
}
function scheduleReport() {
  if (state.timer || !state.entries.size) return;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    if (state.entries.size) { report("occupied"); scheduleReport(); }
  }, REPORT_MS);
  state.timer.unref?.();
}

export type CollectionReadLease = {
  readonly operationId: string;
  databaseStarted: () => void;
  timedOut: () => void;
  finish: (success: boolean) => void;
};
export function acquireCollectionRead(): CollectionReadLease | null {
  if (state.entries.size >= LIMIT) {
    // Saturating counter and rate-limited report: never log request details.
    state.refused = Math.min((state.refused ?? 0) + 1, 65_535);
    if (!state.reported || Date.now() - state.lastReport >= REPORT_MS) report("occupied");
    return null;
  }
  const id = `${state.owner}:${state.next++}`;
  const entry: Entry = { id, started: Date.now(), phase: "ACQUIRED", databaseStarted: false, timedOut: false };
  state.entries.set(id, entry);
  scheduleReport();
  let finished = false;
  return {
    operationId: id,
    databaseStarted: () => {
      if (!finished && state.entries.get(id) === entry) {
        entry.databaseStarted = true;
        entry.phase = entry.timedOut ? "TERMINATION_PENDING" : "EXECUTING";
      }
    },
    timedOut: () => {
      if (!finished && state.entries.get(id) === entry) {
        entry.timedOut = true;
        entry.phase = "TERMINATION_PENDING";
      }
    },
    finish: success => {
      if (finished || state.entries.get(id) !== entry) return;
      finished = true;
      // A failure OR a late success is not independent proof of termination.
      // Never unquarantine based on an elapsed timer or a stale completion.
      if (entry.databaseStarted && (!success || entry.timedOut)) {
        entry.phase = "QUARANTINED";
        if (!state.reported || Date.now() - state.lastReport >= REPORT_MS) report("occupied");
        return;
      }
      state.entries.delete(id);
      if (!state.entries.size) {
        if (state.timer) clearTimeout(state.timer);
        state.timer = undefined;
        if (state.reported) report("recovered");
      }
    },
  };
}
