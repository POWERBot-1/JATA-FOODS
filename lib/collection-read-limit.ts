/** Process-local admission, not distributed control or a database cancellation mechanism. */
const LIMIT = 8;
const REPORT_MS = 60_000;
type Entry = { started: number; databaseStarted: boolean; timedOut: boolean; quarantined: boolean };
type State = { entries: Set<Entry>; timer?: ReturnType<typeof setTimeout>; reported: boolean; lastReport: number };
const root = globalThis as typeof globalThis & { jataCollectionReadState?: State };
const state = root.jataCollectionReadState ??= { entries: new Set(), reported: false, lastReport: 0 };

// Fixed-size aggregate only: no query, URL, identifiers, errors or connection data.
export function collectionReadDiagnostics() {
  const entries = [...state.entries];
  return {
    occupied: entries.length,
    timedOut: entries.filter(entry => entry.timedOut).length,
    quarantined: entries.filter(entry => entry.quarantined).length,
    oldestAgeSeconds: entries.length ? Math.min(86_400, Math.max(0, Math.floor((Date.now() - Math.min(...entries.map(entry => entry.started))) / 1000))) : 0,
    cancellation: "not-implemented" as const,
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
  databaseStarted: () => void;
  timedOut: () => void;
  finish: (success: boolean) => void;
};
export function acquireCollectionRead(): CollectionReadLease | null {
  if (state.entries.size >= LIMIT) return null;
  const entry: Entry = { started: Date.now(), databaseStarted: false, timedOut: false, quarantined: false };
  state.entries.add(entry);
  scheduleReport();
  let finished = false;
  return {
    databaseStarted: () => { if (!finished) entry.databaseStarted = true; },
    timedOut: () => { if (!finished) entry.timedOut = true; },
    finish: success => {
      if (finished) return;
      finished = true;
      // A rejection after database work starts is not proof that every database
      // operation terminated. Retain that slot until this process exits.
      if (!success && entry.databaseStarted) {
        entry.quarantined = true;
        if (!state.reported || Date.now() - state.lastReport >= REPORT_MS) report("occupied");
        return;
      }
      state.entries.delete(entry);
      if (!state.entries.size) {
        if (state.timer) clearTimeout(state.timer);
        state.timer = undefined;
        if (state.reported) report("recovered");
      }
    },
  };
}
