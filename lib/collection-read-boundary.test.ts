import { afterEach, describe, expect, it, vi } from "vitest";
import { boundedCollectionRead, CollectionReadBusy, CollectionReadTimeout, COLLECTION_READ_WAIT_MS } from "./collection-read-boundary";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
afterEach(() => vi.useRealTimers());

describe("collection server read boundary", () => {
  it("returns successful work and releases capacity after success or synchronous failure", async () => {
    expect(await boundedCollectionRead(async () => "ok")).toBe("ok");
    await expect(boundedCollectionRead(() => { throw new Error("broken"); })).rejects.toThrow("broken");
    expect(await Promise.all(Array.from({ length: 8 }, () => boundedCollectionRead(async () => 1)))).toHaveLength(8);
  });

  it("admits only settled capacity after a prolonged stall, including late rejection", async () => {
    vi.useFakeTimers();
    const work = Array.from({ length: 8 }, () => deferred<number>());
    const outcomes = work.map(item => boundedCollectionRead(() => item.promise).catch(error => error));
    await vi.advanceTimersByTimeAsync(COLLECTION_READ_WAIT_MS + 60_000);
    expect((await Promise.all(outcomes)).every(error => error instanceof CollectionReadTimeout)).toBe(true);
    await expect(boundedCollectionRead(async () => 1)).rejects.toBeInstanceOf(CollectionReadBusy);

    work[0].reject(new Error("late failure"));
    await vi.advanceTimersByTimeAsync(0);
    const replacement = deferred<number>();
    const replacementOutcome = boundedCollectionRead(() => replacement.promise).catch(error => error);
    await expect(boundedCollectionRead(async () => 1)).rejects.toBeInstanceOf(CollectionReadBusy);
    await vi.advanceTimersByTimeAsync(COLLECTION_READ_WAIT_MS);
    expect(await replacementOutcome).toBeInstanceOf(CollectionReadTimeout);
    await expect(boundedCollectionRead(async () => 1)).rejects.toBeInstanceOf(CollectionReadBusy);
    replacement.resolve(1);
    work.slice(1).forEach(item => item.resolve(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(await Promise.all(Array.from({ length: 8 }, () => boundedCollectionRead(async () => 1)))).toHaveLength(8);
  });

  it("times out waiting, retains all slots until work actually settles, then recovers", async () => {
    vi.useFakeTimers();
    const work = Array.from({ length: 8 }, () => deferred<number>());
    const outcomes = work.map(item => boundedCollectionRead(() => item.promise).catch(error => error));
    await vi.advanceTimersByTimeAsync(COLLECTION_READ_WAIT_MS - 1);
    await expect(boundedCollectionRead(async () => 1)).rejects.toBeInstanceOf(CollectionReadBusy);
    await vi.advanceTimersByTimeAsync(1);
    expect((await Promise.all(outcomes)).every(error => error instanceof CollectionReadTimeout)).toBe(true);
    await expect(boundedCollectionRead(async () => 1)).rejects.toBeInstanceOf(CollectionReadBusy);
    work[0].reject(new Error("late failure")); // no unhandled rejection; the slot is released only now
    await vi.runAllTicks(); await Promise.resolve(); await Promise.resolve();
    expect(await boundedCollectionRead(async () => 42)).toBe(42);
    work.slice(1).forEach(item => item.resolve(1));
    await Promise.all(work.map(item => item.promise.catch(() => undefined)));
    await Promise.resolve(); await Promise.resolve();
  });
});
