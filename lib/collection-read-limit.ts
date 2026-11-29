/** Process-local safety ceiling, not a distributed rate limiter or a DB cancellation mechanism. */
const LIMIT = 8;
const state = globalThis as typeof globalThis & { jataCollectionReads?: { active: number } };
const reads = state.jataCollectionReads ??= { active: 0 };

export function acquireCollectionRead(): (() => void) | null {
  if (reads.active >= LIMIT) return null;
  reads.active++;
  let released = false;
  return () => {
    if (!released) { released = true; reads.active--; }
  };
}
