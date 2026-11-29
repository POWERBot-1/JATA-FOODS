import { acquireCollectionRead } from "@/lib/collection-read-limit";

// This bounds how long this process waits for a collection read, not delivery of
// the document or the underlying query. A timed-out query retains its slot.
export const COLLECTION_READ_WAIT_MS = 9_000;
export class CollectionReadBusy extends Error {}
export class CollectionReadTimeout extends Error {}

export async function boundedCollectionRead<T>(read: () => Promise<T>): Promise<T> {
  const release = acquireCollectionRead();
  if (!release) throw new CollectionReadBusy("Collection read capacity exhausted");

  // Keep the slot until the actual work settles, even if the caller timed out.
  // Promise.resolve also ensures a synchronous throw releases the slot.
  const work = Promise.resolve().then(read).finally(release);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CollectionReadTimeout("Collection read timed out")), COLLECTION_READ_WAIT_MS);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
