import { acquireCollectionRead } from "@/lib/collection-read-limit";

// This bounds how long this process waits, not the underlying database work.
export const COLLECTION_READ_WAIT_MS = 9_000;
export class CollectionReadBusy extends Error {}
export class CollectionReadTimeout extends Error {}

export async function boundedCollectionRead<T>(read: (databaseStarted: () => void) => Promise<T>): Promise<T> {
  const lease = acquireCollectionRead();
  if (!lease) throw new CollectionReadBusy("Collection read capacity exhausted");

  // A database-started rejection is ambiguous: quarantine rather than reuse.
  // A successful read or an error before database work started can release.
  const work = Promise.resolve().then(() => read(lease.databaseStarted)).then(
    result => { lease.finish(true); return result; },
    error => { lease.finish(false); throw error; },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      lease.timedOut();
      reject(new CollectionReadTimeout("Collection read timed out"));
    }, COLLECTION_READ_WAIT_MS);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
