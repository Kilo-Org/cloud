import { hfTreeUrl, smallestDownloadBytes } from './hf-catalog';
import { hfGet, retryHfQuery } from './hf-request';

/** The most repository tree requests in flight at once for a catalog batch. */
export const SMALLEST_CONCURRENCY = 4;
/** How long a resolved smallest-file answer stays reusable. */
export const SMALLEST_CACHE_TTL_MS = 30 * 60 * 1000;
/** The most resolved answers kept before the least recently used is evicted. */
export const SMALLEST_CACHE_MAX_ENTRIES = 256;

export type SmallestDownloadRequest = {
  readonly id: string;
  readonly parameters: number | undefined;
};

type CacheEntry = {
  readonly value: number | undefined;
  readonly storedAt: number;
};

type PendingFetch = {
  readonly controller: AbortController;
  readonly promise: Promise<number | undefined>;
  subscribers: number;
  settled: boolean;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, PendingFetch>();
const listeners = new Set<() => void>();

function notifyCacheChanged(): void {
  for (const listener of listeners) {
    listener();
  }
}

/** Notifies a mounted catalog screen when a seeded or invalidated exact size changes. */
export function subscribeSmallestDownloads(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Synchronously reads an exact answer already seeded into the bounded cache. */
export function cachedSmallestDownload(id: string, parameters: number | undefined): CacheLookup {
  return readCache(smallestDownloadKey(id, parameters));
}

export const smallestDownloadKey = (id: string, parameters: number | undefined): string =>
  `${id}\u0000${parameters ?? ''}`;

type CacheLookup =
  | { readonly hit: true; readonly value: number | undefined }
  | { readonly hit: false };

function readCache(key: string): CacheLookup {
  const entry = cache.get(key);
  if (entry === undefined) {
    return { hit: false };
  }
  if (Date.now() - entry.storedAt >= SMALLEST_CACHE_TTL_MS) {
    cache.delete(key);
    return { hit: false };
  }
  // A hit refreshes recency, so eviction drops the least recently used answer.
  cache.delete(key);
  cache.set(key, entry);
  return { hit: true, value: entry.value };
}

function writeCache(key: string, value: number | undefined): void {
  cache.delete(key);
  cache.set(key, { value, storedAt: Date.now() });
  while (cache.size > SMALLEST_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
  notifyCacheChanged();
}

/** Drops every cached answer for one repository, whatever its parameter count. */
export function invalidateSmallestDownload(id: string): void {
  const prefix = `${id}\u0000`;
  let removed = false;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) {
      cache.delete(key);
      removed = true;
    }
  }
  if (removed) {
    notifyCacheChanged();
  }
}

/** Drops every cached answer. */
export function clearSmallestDownloadCache(): void {
  if (cache.size > 0) {
    cache.clear();
    notifyCacheChanged();
  }
}

/** Reuses a tree a detail query already fetched without another network request. */
export function seedSmallestDownloadCache(
  id: string,
  tree: unknown,
  parameters: number | undefined
): void {
  writeCache(smallestDownloadKey(id, parameters), smallestDownloadBytes(tree, parameters));
}

async function fetchSmallest(
  id: string,
  parameters: number | undefined,
  signal: AbortSignal
): Promise<number | undefined> {
  let failures = 0;
  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop -- a retry waits for the previous attempt to fail
      const tree = await hfGet(hfTreeUrl(id, 'main'), signal);
      return smallestDownloadBytes(tree.body, parameters);
    } catch (error) {
      if (signal.aborted || !(error instanceof Error) || !retryHfQuery(failures, error)) {
        throw error;
      }
      failures += 1;
    }
  }
}

function startFetch(request: SmallestDownloadRequest, key: string): PendingFetch {
  const controller = new AbortController();
  const { promise, resolve } = Promise.withResolvers<number | undefined>();
  const entry: PendingFetch = { controller, promise, subscribers: 0, settled: false };
  inFlight.set(key, entry);
  void (async () => {
    try {
      const value = await fetchSmallest(request.id, request.parameters, controller.signal);
      writeCache(key, value);
      resolve(value);
    } catch {
      // A failed fetch is not cached: the next batch can try again.
      resolve(undefined);
    } finally {
      entry.settled = true;
      if (inFlight.get(key) === entry) {
        inFlight.delete(key);
      }
    }
  })();
  return entry;
}

async function waitForFetch(
  entry: PendingFetch,
  key: string,
  signal: AbortSignal
): Promise<number | undefined> {
  if (signal.aborted) {
    return undefined;
  }
  entry.subscribers += 1;
  const cancellation = Promise.withResolvers<undefined>();
  let released = false;
  const release = (aborted: boolean): void => {
    if (released) {
      return;
    }
    released = true;
    signal.removeEventListener('abort', onAbort);
    entry.subscribers -= 1;
    if (aborted && entry.subscribers === 0 && !entry.settled) {
      if (inFlight.get(key) === entry) {
        inFlight.delete(key);
      }
      entry.controller.abort();
    }
  };
  const onAbort = (): void => {
    // Detach synchronously so an immediate replacement batch starts a new fetch.
    release(true);
    cancellation.resolve(undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([entry.promise, cancellation.promise]);
  } finally {
    release(isAborted(signal));
  }
}

const isAborted = (signal: AbortSignal): boolean => signal.aborted;

function loadOne(
  request: SmallestDownloadRequest,
  signal: AbortSignal
): Promise<number | undefined> {
  const key = smallestDownloadKey(request.id, request.parameters);
  const cached = readCache(key);
  if (cached.hit) {
    return Promise.resolve(cached.value);
  }
  if (signal.aborted) {
    return Promise.resolve(undefined);
  }
  const existing = inFlight.get(key);
  const entry = existing ?? startFetch(request, key);
  return waitForFetch(entry, key, signal);
}

/**
 * Loads the smallest download size for a batch of catalog rows with bounded
 * concurrency, coalescing duplicate keys and sharing in-flight requests.
 * Each row's answer is passed to `onResult` as soon as it settles, including
 * cached answers before any request starts, so one slow repository does not
 * hold back the rest of the catalog. A failed or aborted row settles with
 * `undefined` so callers can stop waiting. Aborting a batch only detaches its
 * own waiters; the shared fetch is cancelled once no batch is waiting on it.
 */
export async function loadSmallestDownloads(
  requests: readonly SmallestDownloadRequest[],
  options: {
    readonly signal?: AbortSignal;
    readonly concurrency?: number;
    readonly onResult?: (key: string, value: number | undefined) => void;
  } = {}
): Promise<Map<string, number | undefined>> {
  const signal = options.signal ?? new AbortController().signal;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? SMALLEST_CONCURRENCY));
  const results = new Map<string, number | undefined>();
  const queue: SmallestDownloadRequest[] = [];
  const shared: Promise<void>[] = [];
  const seen = new Set<string>();

  const publish = (key: string, value: number | undefined): void => {
    if (results.has(key)) {
      return;
    }
    results.set(key, value);
    options.onResult?.(key, value);
  };

  for (const request of requests) {
    const key = smallestDownloadKey(request.id, request.parameters);
    if (!seen.has(key)) {
      seen.add(key);
      const cached = readCache(key);
      if (cached.hit) {
        publish(key, cached.value);
      } else {
        const existing = inFlight.get(key);
        if (existing !== undefined) {
          shared.push(
            (async () => {
              const value = await waitForFetch(existing, key, signal);
              publish(key, value);
            })()
          );
        } else {
          queue.push(request);
        }
      }
    }
  }

  let next = 0;
  const run = async (): Promise<void> => {
    while (next < queue.length) {
      if (signal.aborted) {
        return;
      }
      const request = queue[next];
      next += 1;
      if (request === undefined) {
        return;
      }
      const key = smallestDownloadKey(request.id, request.parameters);
      // eslint-disable-next-line no-await-in-loop -- each worker runs one bounded queue item at a time
      const value = await loadOne(request, signal);
      publish(key, value);
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, () => run());
  await Promise.all([...workers, ...shared]);

  for (const request of requests) {
    const key = smallestDownloadKey(request.id, request.parameters);
    publish(key, undefined);
  }
  return results;
}
