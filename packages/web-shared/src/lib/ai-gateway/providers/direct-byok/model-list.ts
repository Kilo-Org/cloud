import {
  DirectByokModelArraySchema,
  type DirectByokModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import type { DirectByokProviderMetaId } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/direct-byok-meta';
import {
  FAILURE_BACKOFF_MS,
  type CachedFetchGetter,
  type CachedFetchResult,
} from '@kilocode/web-shared/lib/cached-fetch';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { direct_byok_model_lists } from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';

const TTL_MS = 600_000;
const EMPTY_MODELS: ReadonlyArray<DirectByokModel> = [];

type ModelList = ReadonlyArray<DirectByokModel>;

type CacheWrite =
  | { value: ModelList; state: 'fresh'; at: number }
  | {
      value: ModelList;
      state: 'failed';
      retryAfterMs: number;
      served: 'default' | 'last-known-good';
    };

type ModelListCache = {
  providerId: DirectByokProviderMetaId;
  generation: number;
  cached: CacheWrite | null;
  inFlight: Promise<CachedFetchResult<ModelList>> | null;
};

// Bounded by the lifetime of the model-list getters that act as keys.
const cachesByGetter = new WeakMap<() => Promise<ModelList>, ModelListCache>();

let cacheGeneration = 0;

/** Drops every cached model list so the next read refreshes from the replica. */
export function invalidateDirectByokModelLists(): void {
  cacheGeneration += 1;
}

function syncGeneration(cache: ModelListCache): void {
  if (cache.generation === cacheGeneration) return;
  cache.generation = cacheGeneration;
  cache.cached = null;
  cache.inFlight = null;
}

function recordSuccess(
  cache: ModelListCache,
  generation: number,
  models: ModelList
): CachedFetchResult<ModelList> {
  if (cache.generation === generation) {
    cache.cached = { value: models, state: 'fresh', at: Date.now() };
  }
  return { value: models, coldDefault: false };
}

function recordFailure(
  cache: ModelListCache,
  generation: number,
  cached: CacheWrite | null,
  error: unknown
): CachedFetchResult<ModelList> {
  const served =
    cached === null ? 'default' : cached.state === 'fresh' ? 'last-known-good' : cached.served;
  const reason = (error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, ' ')
    .trim();
  warnExceptInTest(
    `[cached-fetch] directByokModelList[${cache.providerId}] refresh failed: ${reason}; serving the ${served} value, retrying in ${FAILURE_BACKOFF_MS}ms`
  );
  const value = cached === null ? EMPTY_MODELS : cached.value;
  if (cache.generation === generation) {
    cache.cached = {
      value,
      state: 'failed',
      retryAfterMs: Date.now() + FAILURE_BACKOFF_MS,
      served,
    };
  }
  return { value, coldDefault: served === 'default' };
}

function trackInFlight(
  cache: ModelListCache,
  promise: Promise<CachedFetchResult<ModelList>>
): Promise<CachedFetchResult<ModelList>> {
  cache.inFlight = promise;
  const clear = () => {
    if (cache.inFlight === promise) cache.inFlight = null;
  };
  void promise.then(clear, clear);
  return promise;
}

function startSingleRefresh(cache: ModelListCache): Promise<CachedFetchResult<ModelList>> {
  const generation = cache.generation;
  const cached = cache.cached;
  const promise = (async (): Promise<CachedFetchResult<ModelList>> => {
    try {
      const [row] = await readDb
        .select({ models: direct_byok_model_lists.models })
        .from(direct_byok_model_lists)
        .where(eq(direct_byok_model_lists.provider_id, cache.providerId))
        .limit(1);
      return recordSuccess(
        cache,
        generation,
        DirectByokModelArraySchema.parse(row ? row.models : [])
      );
    } catch (error) {
      return recordFailure(cache, generation, cached, error);
    }
  })();
  return trackInFlight(cache, promise);
}

function startBatchRefresh(
  caches: ReadonlyArray<ModelListCache>
): Promise<CachedFetchResult<ModelList>>[] {
  const providerIds = [...new Set(caches.map(cache => cache.providerId))];
  const batch = (async () => {
    try {
      const rows = await readDb
        .select({
          provider_id: direct_byok_model_lists.provider_id,
          models: direct_byok_model_lists.models,
        })
        .from(direct_byok_model_lists)
        .where(inArray(direct_byok_model_lists.provider_id, providerIds));
      return {
        rowsByProviderId: new Map(rows.map(row => [row.provider_id, row.models] as const)),
      };
    } catch (error) {
      return { error };
    }
  })();

  return caches.map(cache => {
    const generation = cache.generation;
    const cached = cache.cached;
    const promise = batch.then((outcome): CachedFetchResult<ModelList> => {
      if ('error' in outcome) return recordFailure(cache, generation, cached, outcome.error);
      try {
        const models = DirectByokModelArraySchema.parse(
          outcome.rowsByProviderId.has(cache.providerId)
            ? outcome.rowsByProviderId.get(cache.providerId)
            : []
        );
        return recordSuccess(cache, generation, models);
      } catch (error) {
        return recordFailure(cache, generation, cached, error);
      }
    });
    return trackInFlight(cache, promise);
  });
}

/**
 * Refreshes the uncached or expired DB-backed model lists among `providers` with at most one
 * replica query, so callers that await each provider's `models()` do not fan out one query per
 * provider. Providers whose model lists are fresh, in failure backoff, or already loading issue no
 * query, and providers without a cached model-list getter are ignored.
 */
export async function preloadDirectByokModelLists(
  providers: ReadonlyArray<Pick<DirectByokModelCacheProvider, 'models'>>
): Promise<void> {
  const pending: Promise<CachedFetchResult<ModelList>>[] = [];
  const toRefresh: ModelListCache[] = [];
  const seen = new Set<ModelListCache>();

  for (const provider of providers) {
    const cache = cachesByGetter.get(provider.models);
    if (!cache || seen.has(cache)) continue;
    seen.add(cache);
    syncGeneration(cache);
    const nowMs = Date.now();
    if (cache.cached?.state === 'fresh' && nowMs - cache.cached.at < TTL_MS) continue;
    if (cache.cached?.state === 'failed' && nowMs < cache.cached.retryAfterMs) continue;
    if (cache.inFlight) {
      pending.push(cache.inFlight);
      continue;
    }
    toRefresh.push(cache);
  }

  if (toRefresh.length > 0) pending.push(...startBatchRefresh(toRefresh));
  await Promise.all(pending);
}

type DirectByokModelCacheProvider = { models: () => Promise<ModelList> };

/**
 * The cached model list of `providerId`, shared across concurrent reads and batched by
 * `preloadDirectByokModelLists`. Keeps the 10-minute TTL, 30-second failure backoff, last-known-good
 * fallback, and per-provider schema validation of `createCachedFetch`.
 */
export function cachedDirectByokModelList(
  providerId: DirectByokProviderMetaId
): CachedFetchGetter<ModelList> {
  const cache: ModelListCache = {
    providerId,
    generation: cacheGeneration,
    cached: null,
    inFlight: null,
  };

  async function getWithSource(): Promise<CachedFetchResult<ModelList>> {
    syncGeneration(cache);
    const nowMs = Date.now();
    if (cache.cached?.state === 'fresh' && nowMs - cache.cached.at < TTL_MS) {
      return { value: cache.cached.value, coldDefault: false };
    }
    if (cache.cached?.state === 'failed' && nowMs < cache.cached.retryAfterMs) {
      return {
        value: cache.cached.value,
        coldDefault: cache.cached.served === 'default',
      };
    }
    if (cache.inFlight) return await cache.inFlight;
    return await startSingleRefresh(cache);
  }

  const get: CachedFetchGetter<ModelList> = async function get() {
    return (await getWithSource()).value;
  };
  get.getWithSource = getWithSource;
  cachesByGetter.set(get, cache);
  return get;
}
