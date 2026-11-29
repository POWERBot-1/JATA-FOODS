import { describe, expect, it, vi } from "vitest";
import { acquireCollectionRead, collectionReadDiagnostics } from "./collection-read-limit";

describe("collection read ceiling", () => {
  it("fails closed at the process ceiling and releases once after completion", () => {
    const leases = Array.from({ length: 8 }, () => acquireCollectionRead());
    try {
      expect(leases.every(Boolean)).toBe(true);
      expect(acquireCollectionRead()).toBeNull();
      expect(new Set(leases.map(lease => lease!.operationId)).size).toBe(8);
      leases[0]!.finish(true); leases[0]!.finish(true);
      const replacement = acquireCollectionRead();
      expect(replacement).not.toBeNull();
      expect(leases.map(lease => lease!.operationId)).not.toContain(replacement!.operationId);
      // A stale completion cannot release its successor's slot.
      leases[0]!.databaseStarted(); leases[0]!.timedOut(); leases[0]!.finish(false);
      expect(collectionReadDiagnostics().occupied).toBe(8);
      expect(acquireCollectionRead()).toBeNull();
      replacement!.finish(true);
    } finally { leases.forEach(lease => lease?.finish(true)); }
    expect(collectionReadDiagnostics().occupied).toBe(0);
  });

  it("reports exhaustion promptly, with bounded counters and no operation identity", () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const leases = Array.from({ length: 8 }, () => acquireCollectionRead()!);
    try {
      let accepted = 0;
      for (let i = 0; i < 70_000; i++) if (acquireCollectionRead()) accepted++;
      expect(accepted).toBe(0);
      expect(collectionReadDiagnostics()).toMatchObject({ capacity: 8, occupied: 8, exhausted: true, refused: 65_535, connectionOwnership: "unverified" });
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(log.mock.calls)).not.toContain(leases[0].operationId);
      leases.forEach(lease => lease.finish(true));
      expect(collectionReadDiagnostics()).toMatchObject({ occupied: 0, exhausted: false });
      expect(log).toHaveBeenCalledTimes(2); // one exhaustion and one recovery
    } finally { leases.forEach(lease => lease.finish(true)); log.mockRestore(); vi.useRealTimers(); }
  });
});
