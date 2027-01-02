/**
 * Bounded, short-lived cache of a per-owner derived value with single-flight
 * loads and an invalidation generation. A mutation invalidates affected owners,
 * and a read that started before the mutation cannot write its stale result
 * back after it.
 *
 * The module is a dependency-free leaf so the sibling Claude billing caches can
 * import it without creating a cycle.
 */

/** How long one cached owner value stays fresh. */
export const CLAUDE_BILLING_OWNER_CACHE_TTL_MS = 30_000;

/** Upper bound on cached owners; the oldest entry is evicted first (LRU). */
export const CLAUDE_BILLING_OWNER_CACHE_MAX_ENTRIES = 1024;

export type BoundedOwnerCacheRead<T> = { hit: true; value: T; tag?: string } | { hit: false };

export type BoundedOwnerCacheLoadResult<T> = {
  value: T;
  tag?: string;
  /** Whether the result may be stored in the process-local cache. */
  cache?: boolean;
};

export type BoundedOwnerCacheLoadOptions = {
  /** Only reuse cached or in-flight work at least as fresh as this tag. */
  expectedTag?: string;
  /** Whether a tag was observed at least as recently as another. */
  isTagAtLeastAsFresh?: (candidate: string, required: string) => boolean;
};

export type BoundedOwnerCacheOptions = {
  ttlMs: number;
  maxEntries: number;
  /**
   * Whether an invalidation of any owner discards in-flight writes for every
   * owner. When false, only the invalidated owner's in-flight read is dropped.
   */
  discardInflightOnAnyInvalidation?: boolean;
};

type CacheEntry<T> = {
  value: T;
  promise: Promise<T>;
  expiresAt: number;
  tag?: string;
};

type InflightEntry<T> = {
  promise: Promise<T>;
  tag?: string | null;
  tagReady: Promise<string | null>;
  resolveTag: (tag: string | null) => void;
};

export type BoundedOwnerCache<T> = {
  generation(): number;
  read(ownerKey: string, now?: number): BoundedOwnerCacheRead<T>;
  write(ownerKey: string, value: T, generation: number, now?: number, tag?: string): void;
  getOrLoad(
    ownerKey: string,
    load: (setStartTag: (tag: string | null) => void) => Promise<BoundedOwnerCacheLoadResult<T>>,
    options?: BoundedOwnerCacheLoadOptions
  ): Promise<T>;
  updateTag(
    ownerKey: string,
    previousTag: string | undefined,
    nextTag: string,
    shouldUpdate: (value: T) => boolean
  ): void;
  invalidate(ownerKey: string): void;
  invalidateAll(): void;
  resetForTest(): void;
};

export function createBoundedOwnerCache<T>({
  ttlMs,
  maxEntries,
  discardInflightOnAnyInvalidation = false,
}: BoundedOwnerCacheOptions): BoundedOwnerCache<T> {
  const entries = new Map<string, CacheEntry<T>>();
  const inflight = new Map<string, InflightEntry<T>>();
  let invalidationGeneration = 0;

  function store(ownerKey: string, value: T, now: number, tag?: string): void {
    entries.delete(ownerKey);
    entries.set(ownerKey, {
      value,
      promise: Promise.resolve(value),
      expiresAt: now + ttlMs,
      ...(tag === undefined ? {} : { tag }),
    });
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  }

  function read(ownerKey: string, now: number = Date.now()): BoundedOwnerCacheRead<T> {
    const entry = entries.get(ownerKey);
    if (!entry) return { hit: false };
    if (entry.expiresAt <= now) {
      entries.delete(ownerKey);
      return { hit: false };
    }
    entries.delete(ownerKey);
    entries.set(ownerKey, entry);
    return entry.tag === undefined
      ? { hit: true, value: entry.value }
      : { hit: true, value: entry.value, tag: entry.tag };
  }

  function write(
    ownerKey: string,
    value: T,
    generation: number,
    now: number = Date.now(),
    tag?: string
  ): void {
    if (generation !== invalidationGeneration) return;
    store(ownerKey, value, now, tag);
  }

  async function getOrLoad(
    ownerKey: string,
    load: (setStartTag: (tag: string | null) => void) => Promise<BoundedOwnerCacheLoadResult<T>>,
    options: BoundedOwnerCacheLoadOptions = {}
  ): Promise<T> {
    const expectedTag = options.expectedTag;
    const isAtLeastAsFresh = (candidate: string | null | undefined, required: string): boolean =>
      candidate !== undefined &&
      candidate !== null &&
      (candidate === required || options.isTagAtLeastAsFresh?.(candidate, required) === true);

    for (;;) {
      const entry = entries.get(ownerKey);
      if (entry !== undefined) {
        if (entry.expiresAt > Date.now()) {
          // Reuse a cached entry the caller's marker read has not caught up to,
          // as well as an exact match.
          if (expectedTag === undefined || isAtLeastAsFresh(entry.tag, expectedTag)) {
            entries.delete(ownerKey);
            entries.set(ownerKey, entry);
            return entry.promise;
          }
        } else {
          entries.delete(ownerKey);
        }
      }

      const pending = inflight.get(ownerKey);
      if (pending) {
        let pendingTag = pending.tag;
        if (pendingTag === undefined) {
          if (expectedTag === undefined) return pending.promise;
          pendingTag = await pending.tagReady;
          if (inflight.get(ownerKey) !== pending) continue;
        }
        if (expectedTag === undefined || isAtLeastAsFresh(pendingTag, expectedTag)) {
          return pending.promise;
        }
      }

      let resolveTag!: (tag: string | null) => void;
      const tagReady = new Promise<string | null>(resolve => {
        resolveTag = resolve;
      });
      const inflightEntry: InflightEntry<T> = {
        promise: Promise.resolve(undefined as T),
        tagReady,
        resolveTag,
        ...(expectedTag === undefined ? {} : { tag: expectedTag }),
      };
      if (expectedTag !== undefined) resolveTag(expectedTag);
      const generationAtStart = discardInflightOnAnyInvalidation
        ? invalidationGeneration
        : undefined;
      inflight.set(ownerKey, inflightEntry);
      inflightEntry.promise = Promise.resolve()
        .then(() =>
          load(tag => {
            if (inflightEntry.tag === undefined) {
              inflightEntry.tag = tag;
              inflightEntry.resolveTag(tag);
            }
          })
        )
        .then(({ value, tag, cache = true }) => {
          // A per-owner invalidation removes this entry from `inflight`; an
          // all-owner invalidation clears the map. A newer tag replaces it. Either
          // way, only the read that is still current and cacheable may store its
          // result.
          const current =
            generationAtStart === undefined || generationAtStart === invalidationGeneration;
          if (current && inflight.get(ownerKey) === inflightEntry && cache) {
            store(ownerKey, value, Date.now(), tag);
          }
          return value;
        })
        .catch(error => {
          if (inflightEntry.tag === undefined) inflightEntry.resolveTag(null);
          throw error;
        })
        .finally(() => {
          inflightEntry.resolveTag(inflightEntry.tag ?? null);
          if (inflight.get(ownerKey) === inflightEntry) inflight.delete(ownerKey);
        });
      return inflightEntry.promise;
    }
  }

  function updateTag(
    ownerKey: string,
    previousTag: string | undefined,
    nextTag: string,
    shouldUpdate: (value: T) => boolean
  ): void {
    const entry = entries.get(ownerKey);
    if (!entry || entry.tag !== previousTag) return;
    if (!shouldUpdate(entry.value)) return;
    entry.tag = nextTag;
  }

  function invalidate(ownerKey: string): void {
    invalidationGeneration += 1;
    entries.delete(ownerKey);
    const pending = inflight.get(ownerKey);
    if (pending) {
      pending.resolveTag(null);
      inflight.delete(ownerKey);
    }
  }

  function invalidateAll(): void {
    invalidationGeneration += 1;
    entries.clear();
    for (const pending of inflight.values()) pending.resolveTag(null);
    inflight.clear();
  }

  return {
    generation: () => invalidationGeneration,
    read,
    write,
    getOrLoad,
    updateTag,
    invalidate,
    invalidateAll,
    resetForTest: invalidateAll,
  };
}
