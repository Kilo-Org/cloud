/**
 * The native clears an account boundary started and has not finished.
 *
 * A boundary waits a bounded time before it publishes the next account, so a slow
 * clear of a device-wide store can still be running then. A writer of that store
 * waits here first: a clear that lands late would otherwise wipe the entries the
 * next account wrote.
 */
const pendingClears = new Set<Promise<void>>();

/** Holds the device-wide writers until `clear` settles, and settles with it. */
export async function trackDeviceClear(clear: Promise<void>): Promise<void> {
  pendingClears.add(clear);
  try {
    await clear;
  } finally {
    pendingClears.delete(clear);
  }
}

/** Resolves once every tracked clear has settled, whatever its outcome. */
export async function whenDeviceClearsSettled(): Promise<void> {
  await Promise.allSettled(pendingClears);
}
