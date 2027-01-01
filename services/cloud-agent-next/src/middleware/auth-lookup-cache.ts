export type SingleFlightTtlCacheOptions<T> = {
  /** Maximum number of cached entries and in-flight lookups retained by this cache. */
  maxEntries: number;
  /** Lifetime of a cached value, measured from the moment its lookup started. */
  ttlMs: number;
  /** Only values accepted here are stored; rejections are never stored. */
  shouldCache?: (value: T) => boolean;
  /** Injectable clock for tests; defaults to the current time at each lookup. */
  now?: () => number;
};

export type SingleFlightTtlCache<T> = {
  getOrLoad(key: string, load: () => T | Promise<T>): Promise<T>;
  invalidate(key: string): void;
  clear(): void;
};

type CacheEntry<T> = {
  value: T;
  expiresAt: number;
};

/** A stable string key for a tuple of lookup dimensions. */
export function authCacheKey(parts: readonly (string | null | undefined)[]): string {
  return JSON.stringify(parts);
}

/** A canonical sorted list of unique authentication methods, or null when none are present. */
export function sortedUniqueAmrOrNull(amr: readonly string[] | undefined): string | null {
  if (amr === undefined || amr.length === 0) return null;
  return [...new Set(amr)].sort().join(',');
}

/**
 * A bounded TTL cache with single-flight coalescing. Positive values live for `ttlMs` from the
 * start of the lookup that produced them, so a slow query never extends its own lifetime.
 * Expired entries are pruned before LRU eviction, the in-flight registry is capped at the same
 * size as the cache, and both synchronous throws and rejections stay uncached.
 */
export function createSingleFlightTtlCache<T>(
  options: SingleFlightTtlCacheOptions<T>
): SingleFlightTtlCache<T> {
  const { maxEntries, ttlMs, shouldCache = () => true, now = () => Date.now() } = options;
  const entries = new Map<string, CacheEntry<T>>();
  const inFlight = new Map<string, Promise<T>>();
  let generation = 0;

  function prune(nowMs: number) {
    for (const [key, entry] of entries) {
      if (nowMs >= entry.expiresAt) entries.delete(key);
    }
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
  }

  function set(key: string, value: T, expiresAt: number) {
    entries.delete(key);
    entries.set(key, { value, expiresAt });
    if (entries.size > maxEntries) prune(now());
  }

  return {
    async getOrLoad(key, load) {
      const nowMs = now();
      const entry = entries.get(key);
      if (entry !== undefined) {
        if (nowMs < entry.expiresAt) {
          // Refresh recency so the oldest unused entry is evicted first.
          entries.delete(key);
          entries.set(key, entry);
          return entry.value;
        }
        entries.delete(key);
      }
      const existing = inFlight.get(key);
      if (existing !== undefined) return existing;

      const startGeneration = generation;
      const startedAt = nowMs;
      let loaded: Promise<T>;
      try {
        loaded = Promise.resolve(load());
      } catch (error) {
        loaded = Promise.reject(error);
      }
      const promise = loaded
        .then(value => {
          if (startGeneration === generation && shouldCache(value)) {
            set(key, value, startedAt + ttlMs);
          }
          return value;
        })
        .finally(() => {
          if (inFlight.get(key) === promise) inFlight.delete(key);
        });
      if (inFlight.size < maxEntries) inFlight.set(key, promise);
      return promise;
    },
    invalidate(key) {
      entries.delete(key);
      inFlight.delete(key);
      generation += 1;
    },
    clear() {
      entries.clear();
      inFlight.clear();
      generation += 1;
    },
  };
}
