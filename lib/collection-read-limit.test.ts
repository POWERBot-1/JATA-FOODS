import { describe, expect, it } from "vitest";
import { acquireCollectionRead } from "./collection-read-limit";

describe("collection read ceiling", () => {
  it("fails closed at the process ceiling and releases once after completion", () => {
    const releases = Array.from({ length: 8 }, () => acquireCollectionRead());
    try {
      expect(releases.every(Boolean)).toBe(true);
      expect(acquireCollectionRead()).toBeNull();
      releases[0]!(); releases[0]!();
      const replacement = acquireCollectionRead();
      expect(replacement).not.toBeNull();
      expect(acquireCollectionRead()).toBeNull();
      replacement!();
    } finally { releases.forEach(release => release?.()); }
  });
});
