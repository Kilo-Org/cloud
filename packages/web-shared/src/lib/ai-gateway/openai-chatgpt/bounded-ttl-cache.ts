/**
 * Generic Map-backed bounded TTL/LRU cache used by the sibling OpenAI ChatGPT
 * cache modules. Dependency-free leaf so those modules have no import cycle.
 *
 * Writes are guarded by a monotonic generation counter: capture generation()
 * before an async read and pass it to write() so an invalidation during the
 * read discards the stale result.
 */

type CacheEntry<T> = { value: T; expiresAt: number };

export type BoundedTtlCache<T> = {
  generation(): number;
  read(key: string, now?: number): T | null;
  write(key: string, value: T, generation: number, now?: number, expiresAt?: number): void;
  invalidate(key: string): void;
  invalidateWhere(predicate: (value: T, key: string) => boolean): void;
  reset(): void;
};

export function createBoundedTtlCache<T>(options: {
  ttlMs: number;
  maxEntries: number;
}): BoundedTtlCache<T> {
  const entries = new Map<string, CacheEntry<T>>();
  let invalidationGeneration = 0;

  return {
    generation: () => invalidationGeneration,
    read(key, now = Date.now()) {
      const entry = entries.get(key);
      if (!entry) return null;
      entries.delete(key);
      if (entry.expiresAt <= now) return null;
      entries.set(key, entry);
      return entry.value;
    },
    write(key, value, generation, now = Date.now(), expiresAt = now + options.ttlMs) {
      if (generation !== invalidationGeneration || expiresAt <= now) return;
      entries.delete(key);
      entries.set(key, { value, expiresAt });
      while (entries.size > options.maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    invalidate(key) {
      invalidationGeneration += 1;
      entries.delete(key);
    },
    invalidateWhere(predicate) {
      invalidationGeneration += 1;
      for (const [key, entry] of entries) {
        if (predicate(entry.value, key)) entries.delete(key);
      }
    },
    reset() {
      invalidationGeneration += 1;
      entries.clear();
    },
  };
}
