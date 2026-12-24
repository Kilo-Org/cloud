export const BYOK_SUPPORTED_MODELS_CACHE_TTL_MS = 5 * 60_000;

const MAX_CACHE_ENTRIES = 2;

export type ByokSupportedModelsCacheKey = 'supported' | 'catalogMode';

type CacheEntry = {
  value: unknown;
  expiresAt: number;
};

type InFlightEntry = {
  generation: number;
  promise: Promise<unknown>;
};

const cache = new Map<ByokSupportedModelsCacheKey, CacheEntry>();
const inFlight = new Map<ByokSupportedModelsCacheKey, InFlightEntry>();
let generation = 0;

/**
 * Returns the cached value for `key`, coalescing concurrent loads and skipping rejected loads.
 * The cache keeps at most `MAX_CACHE_ENTRIES` entries and expires them after
 * `BYOK_SUPPORTED_MODELS_CACHE_TTL_MS`.
 */
export async function getCachedByokSupportedModels<T>(
  key: ByokSupportedModelsCacheKey,
  load: () => Promise<T>
): Promise<T> {
  const now = Date.now();
  const cached = cache.get(key);
  if (cached) {
    if (cached.expiresAt > now) return cached.value as T;
    cache.delete(key);
  }

  const pending = inFlight.get(key);
  if (pending && pending.generation === generation) {
    return pending.promise as Promise<T>;
  }

  const loadGeneration = generation;
  const promise = (async () => {
    try {
      const value = await load();
      if (loadGeneration === generation) {
        cache.set(key, { value, expiresAt: Date.now() + BYOK_SUPPORTED_MODELS_CACHE_TTL_MS });
        while (cache.size > MAX_CACHE_ENTRIES) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey === undefined) break;
          cache.delete(oldestKey);
        }
      }
      return value;
    } finally {
      if (inFlight.get(key)?.generation === loadGeneration) {
        inFlight.delete(key);
      }
    }
  })();

  inFlight.set(key, { generation: loadGeneration, promise });
  return promise;
}

/** Drops cached and in-flight BYOK supported model loads. */
export function invalidateByokSupportedModelsCache() {
  generation += 1;
  cache.clear();
  inFlight.clear();
}
