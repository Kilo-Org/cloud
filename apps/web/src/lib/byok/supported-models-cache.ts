/**
 * Bounded cache for the derived BYOK provider model maps. The maps depend only
 * on gateway/direct-BYOK metadata, which `refreshMetadataCache` refreshes, so a
 * short TTL plus explicit invalidation keeps them fresh without rebuilding both
 * catalogs on every request.
 */
export const BYOK_SUPPORTED_MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
export const BYOK_SUPPORTED_MODELS_CACHE_MAX_ENTRIES = 2;

type CacheEntry = {
  value: Promise<unknown>;
  expiresAt: number;
  generation: number;
};

const entries = new Map<string, CacheEntry>();
let generation = 0;

export function getOrBuildByokSupportedModels<T>(key: string, build: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const existing = entries.get(key);
  if (existing && existing.generation === generation && now < existing.expiresAt) {
    return existing.value as Promise<T>;
  }
  if (existing) entries.delete(key);

  // Evict the oldest entry (Map preserves insertion order) to keep the cache bounded.
  while (entries.size >= BYOK_SUPPORTED_MODELS_CACHE_MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }

  const entry: CacheEntry = {
    value: Promise.resolve().then(build),
    expiresAt: now + BYOK_SUPPORTED_MODELS_CACHE_TTL_MS,
    generation,
  };
  entries.set(key, entry);
  // Never cache a rejected build; leave a replacement entry untouched.
  entry.value.catch(() => {
    if (entries.get(key) === entry) entries.delete(key);
  });
  return entry.value as Promise<T>;
}

/** Invalidates every cached catalog, including builds already in flight. */
export function invalidateByokSupportedModelsCache(): void {
  generation += 1;
  entries.clear();
}
