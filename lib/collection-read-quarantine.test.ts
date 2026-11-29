import { describe, expect, it, vi } from "vitest";
import { boundedCollectionRead, CollectionReadBusy, CollectionReadTimeout, COLLECTION_READ_WAIT_MS } from "./collection-read-boundary";
import { acquireCollectionRead, collectionReadDiagnostics } from "./collection-read-limit";

describe("ambiguous database failure containment", () => {
  it("quarantines after rejection and never double releases; diagnostics are bounded and private", async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const lease = acquireCollectionRead()!;
      lease.databaseStarted(); lease.timedOut(); lease.finish(false); lease.finish(true);
      expect(collectionReadDiagnostics()).toMatchObject({ occupied: 1, timedOut: 1, quarantined: 1, cancellation: "not-implemented" });
      let reject!: (reason: Error) => void;
      const pending = new Promise<number>((_, fail) => { reject = fail; });
      const result = boundedCollectionRead(mark => { mark(); return pending; }).catch(error => error);
      await vi.advanceTimersByTimeAsync(COLLECTION_READ_WAIT_MS);
      expect(await result).toBeInstanceOf(CollectionReadTimeout);
      reject(new Error("private data must not be logged"));
      await vi.advanceTimersByTimeAsync(0);
      expect(collectionReadDiagnostics()).toMatchObject({ occupied: 2, timedOut: 2, quarantined: 2 });
      const rest = Array.from({ length: 6 }, () => acquireCollectionRead()!);
      expect(acquireCollectionRead()).toBeNull();
      await expect(boundedCollectionRead(async () => 1)).rejects.toBeInstanceOf(CollectionReadBusy);
      rest.forEach(item => item.finish(true));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(collectionReadDiagnostics().oldestAgeSeconds).toBeGreaterThanOrEqual(120);
      expect(log.mock.calls.length).toBeLessThanOrEqual(4);
      expect(JSON.stringify(log.mock.calls)).not.toContain("private data");
      expect(collectionReadDiagnostics().occupied).toBe(2); // no production reset/unquarantine API
      // A late success is also only a promise settlement, not independent proof.
      let resolve!: (value: number) => void;
      const late = new Promise<number>(yes => { resolve = yes; });
      const lateResult = boundedCollectionRead(mark => { mark(); return late; }).catch(error => error);
      await vi.advanceTimersByTimeAsync(COLLECTION_READ_WAIT_MS);
      expect(await lateResult).toBeInstanceOf(CollectionReadTimeout);
      resolve(1); await vi.advanceTimersByTimeAsync(0);
      expect(collectionReadDiagnostics()).toMatchObject({ occupied: 3, quarantined: 3, verification: "not-available" });
    } finally { log.mockRestore(); vi.useRealTimers(); }
  });
});
