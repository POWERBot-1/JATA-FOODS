import { describe, expect, it } from "vitest";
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
});
