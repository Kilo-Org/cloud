export const TODO_CACHE_MAX_ENTRIES = 256;
export const TODO_CACHE_TTL_MS = 30_000;

export const TODO_CACHE_MISS = Symbol('todo-cache-miss');

export function isTodoCacheMiss(value: unknown): value is typeof TODO_CACHE_MISS {
  return value === TODO_CACHE_MISS;
}

type CacheEntry<T> = { value: T; expiresAt: number };

export function createBoundedCache<K, T>() {
  const entries = new Map<K, CacheEntry<T>>();
  const pruneExpired = (now: number): void => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(key);
    }
  };
  return {
    read(key: K, now: number): T | typeof TODO_CACHE_MISS {
      pruneExpired(now);
      const entry = entries.get(key);
      if (!entry) return TODO_CACHE_MISS;
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    write(key: K, value: T, now: number): void {
      pruneExpired(now);
      entries.delete(key);
      entries.set(key, { value, expiresAt: now + TODO_CACHE_TTL_MS });
      while (entries.size > TODO_CACHE_MAX_ENTRIES) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
    },
    delete(key: K): void {
      entries.delete(key);
    },
    clear(): void {
      entries.clear();
    },
  };
}

export function arrayItemsMatch(value: unknown, snapshot: unknown[] | null): boolean {
  if (!Array.isArray(value)) return snapshot === null;
  if (snapshot === null || snapshot.length !== value.length) return false;
  for (let index = 0; index < snapshot.length; index++) {
    if (value[index] !== snapshot[index]) return false;
  }
  return true;
}
