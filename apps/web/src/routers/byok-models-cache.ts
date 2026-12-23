type ModelsCacheEntry<T> = { value: T; expiresAt: number };

/**
 * Bounded in-process cache for the derived provider maps, with single-flight
 * refreshes and no negative caching: a failed build leaves the next request to
 * retry instead of serving a cached error.
 */
export function createModelsCatalogCache<T>(maxEntries: number, ttlMs: number) {
  const entries = new Map<string, ModelsCacheEntry<T>>();
  const flights = new Map<string, Promise<T>>();
  let generation = 0;

  return {
    async get(key: string, load: () => Promise<T>): Promise<T> {
      const now = Date.now();
      const cached = entries.get(key);
      if (cached) {
        if (now < cached.expiresAt) {
          entries.delete(key);
          entries.set(key, cached);
          return cached.value;
        }
        entries.delete(key);
      }
      const inFlight = flights.get(key);
      if (inFlight) return inFlight;
      const flightGeneration = generation;
      const flightRef: { promise?: Promise<T> } = {};
      const flight = (async () => {
        await Promise.resolve();
        try {
          const value = await load();
          if (flightGeneration === generation) {
            entries.delete(key);
            while (entries.size >= maxEntries) {
              const oldestKey = entries.keys().next().value;
              if (oldestKey === undefined) break;
              entries.delete(oldestKey);
            }
            entries.set(key, { value, expiresAt: Date.now() + ttlMs });
          }
          return value;
        } finally {
          if (flights.get(key) === flightRef.promise) flights.delete(key);
        }
      })();
      flightRef.promise = flight;
      flights.set(key, flight);
      return flight;
    },
    invalidate() {
      generation += 1;
      entries.clear();
      flights.clear();
    },
  };
}
