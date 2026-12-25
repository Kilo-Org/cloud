import {
  type HfListedModel,
  type HfModelDetail,
  hfRepoInfo,
  hfRepoUrl,
  hfTreeUrl,
  readModelDetail,
  smallestDownloadBytes,
} from './hf-catalog';
import { hfGet } from './hf-request';
import { repoSiblingsTree } from './hf-siblings';

/** How long a resolved smallest-file answer stays reusable. */
export const SMALLEST_CACHE_TTL_MS = 30 * 60 * 1000;
/** The most resolved answers kept before the least recently used is evicted. */
export const SMALLEST_CACHE_MAX_ENTRIES = 256;

type CacheEntry = {
  readonly value: number | undefined;
  readonly storedAt: number;
};

const cache = new Map<string, CacheEntry>();
let revision = 0;
const listeners = new Set<() => void>();

function notify(): void {
  revision += 1;
  for (const listener of listeners) {
    listener();
  }
}

/** Subscribes a React consumer to cache seed, invalidation, and clear updates. */
export function subscribeSmallestDownloadCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Changes whenever the cache is written or dropped. */
export function smallestDownloadCacheRevision(): number {
  return revision;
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
  notify();
}

/** Drops every cached answer for one repository, whatever its parameter count. */
export function invalidateSmallestDownload(id: string): void {
  const prefix = `${id}\u0000`;
  let changed = false;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) {
      cache.delete(key);
      changed = true;
    }
  }
  if (changed) {
    notify();
  }
}

/** Drops every cached answer. */
export function clearSmallestDownloadCache(): void {
  if (cache.size === 0) {
    return;
  }
  cache.clear();
  notify();
}

/** Reuses a tree a detail query already fetched without another network request. */
export function seedSmallestDownloadCache(
  id: string,
  tree: unknown,
  parameters: number | undefined
): void {
  writeCache(smallestDownloadKey(id, parameters), smallestDownloadBytes(tree, parameters));
}

/**
 * Resolves the smallest download size for every visible catalog row without
 * any per-row network request: an exact size seeded by a detail load wins,
 * otherwise the size derived from the list page's siblings is used.
 */
export function resolveSmallestDownloads(
  models: readonly HfListedModel[],
  _cacheRevision?: number
): ReadonlyMap<string, number | undefined> {
  // `_cacheRevision` is the snapshot token callers memoize on; it changes when
  // the cache is written or dropped so a memoized map is recomputed.
  const sizes = new Map<string, number | undefined>();
  for (const model of models) {
    const key = smallestDownloadKey(model.id, model.parameters);
    const cached = readCache(key);
    sizes.set(key, cached.hit ? cached.value : model.smallestDownloadBytes);
  }
  return sizes;
}

/**
 * Fetches a model's pinned metadata and file tree. A `?blobs=true` response
 * whose siblings carry complete blob metadata supplies the tree in the same
 * request; only missing or incomplete siblings trigger the recursive tree
 * fallback. Exact sizes are seeded into the smallest-download cache.
 */
export async function fetchHfModelDetail(id: string, signal: AbortSignal): Promise<HfModelDetail> {
  const repo = await hfGet(hfRepoUrl(id), signal);
  const info = hfRepoInfo.parse(repo.body);
  const siblings = repoSiblingsTree(repo.body);
  const fallback =
    siblings === undefined ? await hfGet(hfTreeUrl(info.id, info.sha), signal) : undefined;
  const tree = siblings ?? fallback?.body;
  const detail = readModelDetail(info, tree);
  seedSmallestDownloadCache(info.id, tree, info.gguf?.total);
  seedSmallestDownloadCache(info.id, tree, undefined);
  return detail;
}
