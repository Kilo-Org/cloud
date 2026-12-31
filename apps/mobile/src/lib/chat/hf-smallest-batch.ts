import {
  type HfFile,
  type HfModelDetail,
  type HfRepoInfo,
  hfRepoInfo,
  hfRepoUrl,
  hfTreeUrl,
  readGgufFiles,
  readModelDetailFromFiles,
  smallestDownloadBytesFromFiles,
} from './hf-catalog';
import { hfGet, retryHfQuery } from './hf-request';

/** The most repository tree requests in flight at once for a catalog batch. */
export const SMALLEST_CONCURRENCY = 4;
/** How long a resolved repository tree stays reusable. */
export const SMALLEST_CACHE_TTL_MS = 30 * 60 * 1000;
/** The most repository trees kept before the least recently used is evicted. */
export const SMALLEST_CACHE_MAX_ENTRIES = 256;

const REVISION = /^[0-9a-f]{40}$/;

export type SmallestDownloadRequest = {
  readonly id: string;
  readonly parameters: number | undefined;
  /** The commit the list row was read at; omitted or malformed values use main. */
  readonly sha?: string;
};

type TreeCacheEntry = { readonly files: readonly HfFile[]; readonly storedAt: number };

type PendingTreeFetch = {
  readonly controller: AbortController;
  readonly promise: Promise<readonly HfFile[]>;
  subscribers: number;
  settled: boolean;
  dropped: boolean;
};

type TreeRow = { readonly key: string; readonly parameters: number | undefined };

type TreeJob = { readonly id: string; readonly revision: string; readonly rows: TreeRow[] };

const cache = new Map<string, TreeCacheEntry>();
const inFlight = new Map<string, PendingTreeFetch>();

const treeKey = (id: string, revision: string): string => `${id}\u0000${revision}`;

const revisionOf = (sha: string | undefined): string =>
  sha !== undefined && REVISION.test(sha) ? sha : 'main';

export const smallestDownloadKey = (id: string, parameters: number | undefined): string =>
  `${id}\u0000${parameters ?? ''}`;

type TreeCacheLookup =
  | { readonly hit: true; readonly files: readonly HfFile[] }
  | { readonly hit: false };

function readTreeCache(key: string): TreeCacheLookup {
  const entry = cache.get(key);
  if (entry === undefined) {
    return { hit: false };
  }
  if (Date.now() - entry.storedAt >= SMALLEST_CACHE_TTL_MS) {
    cache.delete(key);
    return { hit: false };
  }
  // A hit refreshes recency, so eviction drops the least recently used tree.
  cache.delete(key);
  cache.set(key, entry);
  return { hit: true, files: entry.files };
}

function writeTreeCache(key: string, files: readonly HfFile[]): void {
  cache.delete(key);
  cache.set(key, { files, storedAt: Date.now() });
  while (cache.size > SMALLEST_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
}

/** Drops every cached tree and cancels every in-flight fetch for one repository. */
export function invalidateSmallestDownload(id: string): void {
  const prefix = `${id}\u0000`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) {
      cache.delete(key);
    }
  }
  for (const [key, entry] of inFlight) {
    if (key.startsWith(prefix)) {
      entry.dropped = true;
      inFlight.delete(key);
      entry.controller.abort();
    }
  }
}

/** Drops every cached tree and cancels every in-flight fetch. */
export function clearSmallestDownloadCache(): void {
  cache.clear();
  for (const entry of inFlight.values()) {
    entry.dropped = true;
    entry.controller.abort();
  }
  inFlight.clear();
}

const abortReason = (signal: AbortSignal): Error =>
  signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('Aborted'), { name: 'AbortError' });

async function waitForTree(
  entry: PendingTreeFetch,
  key: string,
  signal: AbortSignal
): Promise<readonly HfFile[]> {
  if (signal.aborted) {
    throw abortReason(signal);
  }
  entry.subscribers += 1;
  const cancellation = Promise.withResolvers<'aborted'>();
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
    // Detach synchronously so an immediate replacement request starts a new fetch.
    release(true);
    cancellation.resolve('aborted');
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const result = await Promise.race([entry.promise, cancellation.promise]);
    if (result === 'aborted') {
      throw abortReason(signal);
    }
    return result;
  } finally {
    release(signal.aborted);
  }
}

function startTreeFetch(id: string, revision: string, key: string): PendingTreeFetch {
  const controller = new AbortController();
  const { promise, resolve, reject } = Promise.withResolvers<readonly HfFile[]>();
  const entry: PendingTreeFetch = {
    controller,
    promise,
    subscribers: 0,
    settled: false,
    dropped: false,
  };
  inFlight.set(key, entry);
  const awaitWithoutUnhandledRejection = async (): Promise<void> => {
    try {
      await promise;
    } catch {
      // Callers observe the rejection through waitForTree; this only prevents an
      // unhandled rejection when every waiter has already detached.
    }
  };
  void awaitWithoutUnhandledRejection();
  void (async () => {
    try {
      const tree = await hfGet(hfTreeUrl(id, revision), controller.signal);
      // A dropped fetch that still resolves may settle its existing waiters, but the
      // cache guard below keeps its stale tree out of the cache.
      if (controller.signal.aborted && !entry.dropped) {
        throw abortReason(controller.signal);
      }
      const files = readGgufFiles(tree.body);
      if (inFlight.get(key) === entry) {
        writeTreeCache(key, files);
      }
      resolve(files);
    } catch (error) {
      reject(error);
    } finally {
      entry.settled = true;
      if (inFlight.get(key) === entry) {
        inFlight.delete(key);
      }
    }
  })();
  return entry;
}

/**
 * Loads the parsed runnable GGUF files for one repository revision. Successful
 * trees are cached by (id, revision), and concurrent callers share one request.
 */
export function loadRepoGgufFiles(
  id: string,
  revision: string,
  signal: AbortSignal = new AbortController().signal
): Promise<readonly HfFile[]> {
  if (signal.aborted) {
    return Promise.reject(abortReason(signal));
  }
  const key = treeKey(id, revision);
  const cached = readTreeCache(key);
  if (cached.hit) {
    return Promise.resolve(cached.files);
  }
  const existing = inFlight.get(key);
  const entry = existing ?? startTreeFetch(id, revision, key);
  return waitForTree(entry, key, signal);
}

async function loadRepoGgufFilesWithRetry(
  id: string,
  revision: string,
  signal: AbortSignal
): Promise<readonly HfFile[]> {
  let failures = 0;
  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop -- a retry waits for the previous attempt to fail
      return await loadRepoGgufFiles(id, revision, signal);
    } catch (error) {
      if (signal.aborted || !(error instanceof Error) || !retryHfQuery(failures, error)) {
        throw error;
      }
      failures += 1;
    }
  }
}

async function resolveRepoInfo(
  target: string | HfRepoInfo,
  signal: AbortSignal
): Promise<HfRepoInfo> {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- callers pass either a repository id to fetch or an already parsed repository info
  if (typeof target !== 'string') {
    return target;
  }
  const repo = await hfGet(hfRepoUrl(target), signal);
  return hfRepoInfo.parse(repo.body);
}

/** Loads one repository's detail, sharing the list's parsed tree cache. */
export async function loadHfModelDetail(
  target: string | HfRepoInfo,
  signal: AbortSignal = new AbortController().signal
): Promise<HfModelDetail> {
  const info = await resolveRepoInfo(target, signal);
  const files = await loadRepoGgufFiles(info.id, info.sha, signal);
  return readModelDetailFromFiles(info, files);
}

/**
 * Loads the smallest download size for a batch of catalog rows with bounded
 * concurrency, coalescing repeated repository revisions and sharing in-flight
 * tree requests. Each row's answer is passed to `onResult` as soon as it
 * settles, including cached answers before any request starts, so one slow
 * repository does not hold back the rest of the catalog. A failed or aborted
 * row settles with `undefined` so callers can stop waiting. Aborting a batch
 * only detaches its own waiters; the shared tree fetch is cancelled once no
 * batch is waiting on it.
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
  const queue: TreeJob[] = [];
  const trees = new Map<string, TreeJob>();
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
      const revision = revisionOf(request.sha);
      const tree = treeKey(request.id, revision);
      const cached = readTreeCache(tree);
      if (cached.hit) {
        publish(key, smallestDownloadBytesFromFiles(cached.files, request.parameters));
      } else {
        let job = trees.get(tree);
        if (job === undefined) {
          job = { id: request.id, revision, rows: [] };
          trees.set(tree, job);
          queue.push(job);
        }
        job.rows.push({ key, parameters: request.parameters });
      }
    }
  }

  let next = 0;
  const run = async (): Promise<void> => {
    while (next < queue.length) {
      if (signal.aborted) {
        return;
      }
      const job = queue[next];
      next += 1;
      if (job === undefined) {
        return;
      }
      try {
        // eslint-disable-next-line no-await-in-loop -- each worker runs one bounded tree item at a time
        const files = await loadRepoGgufFilesWithRetry(job.id, job.revision, signal);
        for (const row of job.rows) {
          publish(row.key, smallestDownloadBytesFromFiles(files, row.parameters));
        }
      } catch {
        for (const row of job.rows) {
          publish(row.key, undefined);
        }
      }
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, () => run());
  await Promise.all(workers);

  for (const request of requests) {
    const key = smallestDownloadKey(request.id, request.parameters);
    publish(key, undefined);
  }
  return results;
}

export { createSmallestDownloadBatcher, SMALLEST_PUBLISH_WINDOW_MS } from './hf-smallest-batcher';
export type { SmallestDownloadBatcher } from './hf-smallest-batcher';
