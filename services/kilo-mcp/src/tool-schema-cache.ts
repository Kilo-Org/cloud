export type ToolSchemaCache = {
  getOrBuild(key: string, build: () => Record<string, unknown>): Record<string, unknown>;
  clear(): void;
};

type CachedToolSchema = {
  inputSchema: Record<string, unknown>;
  expiresAt: number;
};

/**
 * Bounded, time-limited cache of resolved tool input schemas. Insertion order
 * doubles as recency: a hit refreshes recency, expired entries rebuild, and the
 * oldest entry is evicted once `maxEntries` is reached.
 */
export function createToolSchemaCache(options: {
  maxEntries: number;
  ttlMs: number;
}): ToolSchemaCache {
  const entries = new Map<string, CachedToolSchema>();
  return {
    getOrBuild(key, build) {
      const now = Date.now();
      const cached = entries.get(key);
      if (cached && cached.expiresAt > now) {
        // Refresh recency so the Map insertion order remains a bounded LRU.
        entries.delete(key);
        entries.set(key, cached);
        return cached.inputSchema;
      }
      if (cached) entries.delete(key);
      const inputSchema = build();
      if (entries.size >= options.maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey !== undefined) entries.delete(oldestKey);
      }
      entries.set(key, {
        inputSchema,
        expiresAt: now + options.ttlMs,
      });
      return inputSchema;
    },
    clear() {
      entries.clear();
    },
  };
}
