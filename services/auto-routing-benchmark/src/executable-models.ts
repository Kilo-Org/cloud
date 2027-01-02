import {
  ALIAS_MODEL_PREFIX,
  resolveConcreteCatalogModel,
  type BenchmarkIdentity,
} from '@kilocode/auto-routing-contracts';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type * as z from 'zod';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  fetchBenchmarkUserToken,
  invalidateBenchmarkBotTokenCache,
  type BenchmarkBotTokenEnv,
} from './benchmark-token';
import {
  BenchmarkModelCatalogSchema,
  catalogModelIsBenchmarkEligible,
  catalogSupportsBenchmarkPair,
} from './platform-models';
import { currentTraceContext, withTraceRequestInit } from './trace';

const CATALOG_CACHE_MAX_ENTRIES = 16;
const CATALOG_CACHE_TTL_MS = 60_000;

type CatalogCacheEntry = {
  catalog: z.infer<typeof BenchmarkModelCatalogSchema>;
  expiresAt: number;
};
type CatalogCacheMap = Map<string, CatalogCacheEntry>;

let catalogCaches = new WeakMap<object, WeakMap<typeof fetch, CatalogCacheMap>>();
let catalogCacheGeneration = 0;

/** Clears every cached catalog and fences in-flight fetches from repopulating the cache. */
export function invalidateExecutableBenchmarkModelCatalogCache(): void {
  catalogCacheGeneration += 1;
  catalogCaches = new WeakMap();
}

function catalogCacheFor(env: BenchmarkBotTokenEnv, fetchImpl: typeof fetch): CatalogCacheMap {
  const root = env.STS ?? env;
  let byFetch = catalogCaches.get(root);
  if (byFetch === undefined) {
    byFetch = new WeakMap();
    catalogCaches.set(root, byFetch);
  }
  let cache = byFetch.get(fetchImpl);
  if (cache === undefined) {
    cache = new Map();
    byFetch.set(fetchImpl, cache);
  }
  return cache;
}

type RequiredModelPair = { model: string; variant: string | null };

function catalogCoversModels(
  catalog: z.infer<typeof BenchmarkModelCatalogSchema>,
  requiredModelIds: readonly string[] | undefined,
  requiredModelPairs: readonly RequiredModelPair[] | undefined
): boolean {
  if (requiredModelIds === undefined && requiredModelPairs === undefined) return true;
  const modelsById = new Map(catalog.data.map(model => [model.id, model]));
  if (requiredModelIds !== undefined) {
    for (const modelId of requiredModelIds) {
      if (!modelsById.has(modelId)) return false;
      // Aliases resolve only through a concrete target entry in the same catalog.
      if (
        modelId.startsWith(ALIAS_MODEL_PREFIX) &&
        resolveConcreteCatalogModel(modelId, modelsById) === undefined
      ) {
        return false;
      }
    }
  }
  if (
    requiredModelPairs !== undefined &&
    !requiredModelPairs.every(pair => catalogSupportsBenchmarkPair(catalog, pair))
  ) {
    return false;
  }
  return true;
}

function cacheCatalog(cache: CatalogCacheMap, key: string, entry: CatalogCacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > CATALOG_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

// The organization catalog verifies the `kilo-api` audience, so it gets only a `kilo-api`
// token, never the gateway token the CLI container holds.
export async function fetchExecutableBenchmarkModelCatalog(
  env: BenchmarkBotTokenEnv,
  identity: BenchmarkIdentity,
  fetchImpl: typeof fetch = fetch,
  /** A `kilo-api` token the caller already minted, so one queue message mints it once. */
  mintedApiToken?: string,
  ctx?: SecretsExecutionContext,
  options: {
    bypassCache?: boolean;
    /** Models the caller is about to resolve; a cached catalog missing one is refreshed. */
    requiredModelIds?: readonly string[];
    /** Exact model/variant pairs the caller is about to resolve; a cached catalog missing one is refreshed. */
    requiredModelPairs?: readonly RequiredModelPair[];
  } = {}
): Promise<z.infer<typeof BenchmarkModelCatalogSchema>> {
  const { benchmarkUserId, benchmarkOrgId } = identity;
  const useCache = mintedApiToken === undefined && !options.bypassCache;
  const generation = catalogCacheGeneration;
  const cacheKey = JSON.stringify([env.KILO_CLI_API_URL, benchmarkUserId, benchmarkOrgId]);
  let cache: CatalogCacheMap | undefined;
  if (useCache) {
    cache = catalogCacheFor(env, fetchImpl);
    const cached = cache.get(cacheKey);
    if (cached !== undefined) {
      if (cached.expiresAt > Date.now()) {
        if (
          catalogCoversModels(cached.catalog, options.requiredModelIds, options.requiredModelPairs)
        ) {
          cache.delete(cacheKey);
          cache.set(cacheKey, cached);
          return cached.catalog;
        }
      } else {
        cache.delete(cacheKey);
      }
    }
  }
  const token =
    mintedApiToken ??
    (await fetchBenchmarkUserToken(
      env,
      benchmarkUserId,
      benchmarkOrgId,
      KILO_API_AUDIENCE,
      fetchImpl,
      ctx
    ));
  const path = `/api/organizations/${encodeURIComponent(benchmarkOrgId)}/models`;
  const response = await fetchImpl(
    new URL(path, env.KILO_CLI_API_URL),
    withTraceRequestInit(
      {
        headers: {
          authorization: `Bearer ${token}`,
          'X-KiloCode-OrganizationId': benchmarkOrgId,
        },
        signal: AbortSignal.timeout(10_000),
        redirect: 'manual',
      },
      currentTraceContext()
    )
  );
  if (!response.ok) {
    if (response.status === 401) {
      invalidateBenchmarkBotTokenCache();
      invalidateExecutableBenchmarkModelCatalogCache();
    }
    throw new Error(`benchmark executable model catalog failed: HTTP ${response.status}`);
  }
  const catalog = BenchmarkModelCatalogSchema.parse(await response.json());
  const result = { data: catalog.data.filter(catalogModelIsBenchmarkEligible) };
  if (useCache && cache !== undefined && generation === catalogCacheGeneration) {
    cacheCatalog(cache, cacheKey, {
      catalog: result,
      expiresAt: Date.now() + CATALOG_CACHE_TTL_MS,
    });
  }
  return result;
}
