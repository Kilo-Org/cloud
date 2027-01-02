export type TtlSingleFlightCacheEntry<TValue, TMeta> = {
  value: TValue;
  expiresAt: number;
  meta: TMeta;
};

type TtlSingleFlightCacheOptions<TValue, TMeta> = {
  ttlMs: number;
  maxEntries: number;
  onExpire?: (key: string, entry: TtlSingleFlightCacheEntry<TValue, TMeta>) => void;
};

export function createTtlSingleFlightCache<TValue, TMeta = undefined>(
  options: TtlSingleFlightCacheOptions<TValue, TMeta>
) {
  const cache = new Map<string, TtlSingleFlightCacheEntry<TValue, TMeta>>();
  const inFlight = new Map<string, { generation: number; promise: Promise<TValue> }>();
  let generation = 0;

  function getFresh(key: string, touch = true) {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt > Date.now()) {
      if (touch) {
        cache.delete(key);
        cache.set(key, entry);
      }
      return entry;
    }
    cache.delete(key);
    options.onExpire?.(key, entry);
    return undefined;
  }

  const getEntry = (key: string) => cache.get(key);

  function set(key: string, value: TValue, meta: TMeta, keepExpiry = false): void {
    const existing = cache.get(key);
    cache.delete(key);
    cache.set(key, {
      value,
      expiresAt: keepExpiry && existing ? existing.expiresAt : Date.now() + options.ttlMs,
      meta,
    });
    while (cache.size > options.maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }

  const getPending = (key: string): Promise<TValue> | undefined => {
    const pending = inFlight.get(key);
    return pending?.generation === generation ? pending.promise : undefined;
  };

  function runSingleFlight(
    key: string,
    loader: () => Promise<TValue>,
    onLoaded: (value: TValue, isCurrent: boolean) => TValue
  ): Promise<TValue> {
    const startGeneration = generation;
    const promise = Promise.resolve()
      .then(loader)
      .then(value => onLoaded(value, startGeneration === generation))
      .finally(() => {
        if (inFlight.get(key)?.promise === promise) inFlight.delete(key);
      });
    inFlight.set(key, { generation: startGeneration, promise });
    return promise;
  }

  const remove = (key: string, target: 'all' | 'cache' | 'inFlight' = 'all'): void => {
    if (target !== 'inFlight') cache.delete(key);
    if (target !== 'cache') inFlight.delete(key);
  };

  const invalidate = (keys?: readonly string[]): void => {
    generation += 1;
    if (keys) {
      for (const key of keys) remove(key);
    } else {
      cache.clear();
      inFlight.clear();
    }
  };

  return { getFresh, getEntry, set, getPending, runSingleFlight, remove, invalidate };
}
