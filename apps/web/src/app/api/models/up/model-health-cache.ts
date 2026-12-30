export type ModelHealthBucket = 'current' | 'previous' | 'baseline';

export type ModelHealthBucketStats = {
  requests: number;
  uniqueUsers: number;
};

export type ModelHealthModelStats = Record<ModelHealthBucket, ModelHealthBucketStats>;

export type ModelHealthStatsByModel = Map<string, ModelHealthModelStats>;

export type ModelHealthStatsQuery = (
  anchorMs: number,
  modelIds: readonly string[]
) => Promise<ModelHealthStatsByModel>;

// Live probes are aligned to this bucket so concurrent callers share one query.
export const LIVE_PROBE_BUCKET_MS = 10 * 1000;

// Bounds the process-local cache of successful live-probe aggregates.
export const MODEL_HEALTH_CACHE_MAX_ENTRIES = 64;

type ModelHealthCacheEntry = {
  expiresAt: number;
  stats?: ModelHealthStatsByModel;
  pending?: Promise<ModelHealthStatsByModel>;
};

let modelHealthCache = new Map<string, ModelHealthCacheEntry>();
let modelHealthCacheModelSignature: string | null = null;

function liveProbeSignature(sortedModelIds: readonly string[]): string {
  return JSON.stringify(sortedModelIds);
}

function liveProbeCacheKey(bucketMs: number, sortedModelIds: readonly string[]): string {
  return JSON.stringify([bucketMs, sortedModelIds]);
}

function pruneExpiredModelHealthCache(nowMs: number): void {
  for (const [key, entry] of modelHealthCache) {
    if (entry.expiresAt <= nowMs) {
      modelHealthCache.delete(key);
    }
  }
}

function invalidateObsoleteModelHealthCache(signature: string, nowMs: number): void {
  if (modelHealthCacheModelSignature !== signature) {
    modelHealthCache = new Map();
    modelHealthCacheModelSignature = signature;
  }
  pruneExpiredModelHealthCache(nowMs);
}

export async function getLiveProbeModelStats(
  bucketMs: number,
  modelIds: readonly string[],
  nowMs: number,
  query: ModelHealthStatsQuery
): Promise<ModelHealthStatsByModel> {
  const sortedModelIds = [...modelIds].sort();
  invalidateObsoleteModelHealthCache(liveProbeSignature(sortedModelIds), nowMs);
  const cache = modelHealthCache;
  const key = liveProbeCacheKey(bucketMs, sortedModelIds);

  const existing = cache.get(key);
  if (existing) {
    if (existing.expiresAt <= nowMs) {
      cache.delete(key);
    } else if (existing.stats) {
      return existing.stats;
    } else if (existing.pending) {
      return existing.pending;
    }
  }

  if (cache.size >= MODEL_HEALTH_CACHE_MAX_ENTRIES) {
    // Exhausted capacity bypasses the cache instead of growing pending work.
    return query(bucketMs, modelIds);
  }

  const entry: ModelHealthCacheEntry = {
    expiresAt: bucketMs + LIVE_PROBE_BUCKET_MS,
  };
  const pending = query(bucketMs, modelIds).then(
    stats => {
      // Only the entry still registered for this key may publish its result.
      if (cache.get(key) === entry) {
        entry.stats = stats;
        delete entry.pending;
      }
      return stats;
    },
    error => {
      // Only remove an entry that has not been replaced or invalidated.
      if (cache.get(key) === entry) {
        cache.delete(key);
      }
      throw error;
    }
  );
  entry.pending = pending;
  cache.set(key, entry);
  return pending;
}

export function resetModelHealthCacheForTests(): void {
  modelHealthCache = new Map();
  modelHealthCacheModelSignature = null;
}

export function getModelHealthCacheSizeForTests(): number {
  return modelHealthCache.size;
}
