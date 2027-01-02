export type SingleFlightTtlCache<T> = {
  get(load: () => Promise<T>): Promise<T>;
  invalidate(): void;
};

/**
 * A single-flight TTL cache with generation-based invalidation. Concurrent loads share one
 * in-flight promise, rejected loads are not cached, and invalidation prevents a pre-invalidation
 * in-flight load from repopulating the cache.
 */
export function createSingleFlightTtlCache<T>(
  ttlMs: number,
  shouldCache: (value: T) => boolean = () => true
): SingleFlightTtlCache<T> {
  let cache: { value: T; expiresAt: number } | null = null;
  let inFlight: { generation: number; promise: Promise<T> } | null = null;
  let generation = 0;

  return {
    async get(load) {
      const now = Date.now();
      if (cache) {
        if (cache.expiresAt > now) return cache.value;
        cache = null;
      }
      const currentGeneration = generation;
      const currentInFlight = inFlight;
      if (currentInFlight && currentInFlight.generation === currentGeneration) {
        return currentInFlight.promise;
      }
      const promise = load();
      const inFlightEntry = { generation: currentGeneration, promise };
      inFlight = inFlightEntry;
      try {
        const value = await promise;
        if (currentGeneration === generation && shouldCache(value)) {
          cache = { value, expiresAt: Date.now() + ttlMs };
        }
        return value;
      } finally {
        if (inFlight === inFlightEntry) {
          inFlight = null;
        }
      }
    },
    invalidate() {
      generation += 1;
      cache = null;
      inFlight = null;
    },
  };
}
