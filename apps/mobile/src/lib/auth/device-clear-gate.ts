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

/**
 * The latest OS search-index clear attempt and whether it failed. The attempt
 * counter keeps a slow clear that settles after a newer one from overwriting
 * the newer outcome.
 */
let searchIndexClearAttempt = 0;
let searchIndexClearFailed = false;

/**
 * Runs one OS search-index clear and records its outcome for the current
 * attempt. The rejection is rethrown so the account boundary can refuse the
 * transition; a failure stays recorded until a newer attempt succeeds.
 */
export async function runSearchIndexClear(clear: () => Promise<void>): Promise<void> {
  searchIndexClearAttempt += 1;
  const attempt = searchIndexClearAttempt;
  try {
    await clear();
    if (attempt === searchIndexClearAttempt) {
      searchIndexClearFailed = false;
    }
  } catch (error) {
    if (attempt === searchIndexClearAttempt) {
      searchIndexClearFailed = true;
    }
    throw error;
  }
}

/** Whether the latest OS search-index clear attempt failed. */
export function hasSearchIndexClearFailed(): boolean {
  return searchIndexClearFailed;
}
