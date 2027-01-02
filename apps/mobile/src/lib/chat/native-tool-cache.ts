import { type ToolDefinition } from '@kilocode/harness-sdk';

type NativeToolCacheEntry<T> = {
  readonly value: T;
  readonly storedAt: number;
};

/**
 * Bounded TTL/LRU cache keyed by a tool's offered definition. Oversized or
 * non-serializable keys bypass the cache; hits refresh recency, expired entries
 * recompute, and writes evict the least recently used entry past capacity.
 */
export function createNativeToolCache<T>(options: {
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly maxKeyLength: number;
}) {
  const entries = new Map<string, NativeToolCacheEntry<T>>();
  const keyFor = (tool: ToolDefinition): string | undefined => {
    try {
      const key = JSON.stringify([tool.name, tool.description, tool.parameters]);
      return key.length > options.maxKeyLength ? undefined : key;
    } catch {
      return undefined;
    }
  };

  return {
    clear(): void {
      entries.clear();
    },
    getOrCompute(tool: ToolDefinition, compute: () => T): T {
      const key = keyFor(tool);
      if (key === undefined) {
        return compute();
      }
      const now = Date.now();
      const entry = entries.get(key);
      if (entry !== undefined && now - entry.storedAt < options.ttlMs) {
        // A hit refreshes recency, so eviction drops the least recently used entry.
        entries.delete(key);
        entries.set(key, entry);
        return entry.value;
      }
      entries.delete(key);
      const value = compute();
      entries.set(key, { value, storedAt: now });
      while (entries.size > options.maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        entries.delete(oldest);
      }
      return value;
    },
  };
}
