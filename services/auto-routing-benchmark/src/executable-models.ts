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

export const EXECUTABLE_CATALOG_CACHE_TTL_MS = 30_000;
export const EXECUTABLE_CATALOG_CACHE_MAX_ENTRIES = 16;

type ExecutableCatalogCacheEntry = {
  catalog: z.infer<typeof BenchmarkModelCatalogSchema>;
  expiresAt: number;
};

let executableCatalogCacheGeneration = 0;
let executableCatalogCaches = new WeakMap<typeof fetch, Map<string, ExecutableCatalogCacheEntry>>();
let executableCatalogFillSequences = new WeakMap<typeof fetch, Map<string, number>>();
let nextExecutableCatalogFillSequence = 1;
const credentialContextIds = new WeakMap<object, number>();
let nextCredentialContextId = 1;

function credentialContextId(value: object | undefined): number {
  if (value === undefined) return 0;
  let id = credentialContextIds.get(value);
  if (id === undefined) {
    id = nextCredentialContextId;
    nextCredentialContextId += 1;
    credentialContextIds.set(value, id);
  }
  return id;
}

function credentialFingerprint(value: string | undefined): string {
  if (!value) return '';
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16)}:${(second >>> 0).toString(16)}`;
}

/** Drops every cached executable catalog and fences in-flight fills from restoring old data. */
export function invalidateExecutableBenchmarkModelCatalogCache(): void {
  executableCatalogCacheGeneration += 1;
  executableCatalogCaches = new WeakMap();
  executableCatalogFillSequences = new WeakMap();
}

function executableCatalogCacheBucket(
  fetchImpl: typeof fetch
): Map<string, ExecutableCatalogCacheEntry> {
  let bucket = executableCatalogCaches.get(fetchImpl);
  if (bucket === undefined) {
    bucket = new Map();
    executableCatalogCaches.set(fetchImpl, bucket);
  }
  return bucket;
}

function touchExecutableCatalogCacheEntry(
  bucket: Map<string, ExecutableCatalogCacheEntry>,
  key: string,
  entry: ExecutableCatalogCacheEntry
): void {
  bucket.delete(key);
  bucket.set(key, entry);
}

function beginExecutableCatalogFill(fetchImpl: typeof fetch, key: string): number {
  const sequence = nextExecutableCatalogFillSequence;
  nextExecutableCatalogFillSequence += 1;
  let sequences = executableCatalogFillSequences.get(fetchImpl);
  if (sequences === undefined) {
    sequences = new Map();
    executableCatalogFillSequences.set(fetchImpl, sequences);
  }
  sequences.delete(key);
  sequences.set(key, sequence);
  while (sequences.size > EXECUTABLE_CATALOG_CACHE_MAX_ENTRIES) {
    const oldest = sequences.keys().next().value;
    if (oldest === undefined) break;
    sequences.delete(oldest);
  }
  return sequence;
}

function isLatestExecutableCatalogFill(
  fetchImpl: typeof fetch,
  key: string,
  sequence: number
): boolean {
  return executableCatalogFillSequences.get(fetchImpl)?.get(key) === sequence;
}

function executableCatalogCacheKey(
  env: BenchmarkBotTokenEnv,
  identity: BenchmarkIdentity,
  mintedApiToken: string | undefined,
  ctx: SecretsExecutionContext | undefined
): string {
  return JSON.stringify([
    env.KILO_CLI_API_URL,
    identity.benchmarkUserId,
    identity.benchmarkOrgId,
    credentialContextId(env.STS),
    credentialContextId(ctx),
    env.STS_ENVIRONMENT ?? '',
    credentialFingerprint(env.STS_BROKER_CALLER_HMAC_KEY),
    credentialFingerprint(mintedApiToken),
  ]);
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

export type FetchExecutableBenchmarkCatalogOptions = {
  /** Reuse a bounded, short-lived parsed catalog for the scheduler drain and probe paths. */
  cache?: boolean;
  /** Bypass a cached catalog before a decision and replace it with the fresh result. */
  refresh?: boolean;
  /** Skip both cache reads and writes, leaving existing entries untouched. */
  bypassCache?: boolean;
  /** Models the caller is about to resolve; a cached catalog missing one is refreshed. */
  requiredModelIds?: readonly string[];
  /** Exact model/variant pairs the caller is about to resolve; a cached catalog missing one is refreshed. */
  requiredModelPairs?: readonly RequiredModelPair[];
  /** Reports whether the returned catalog came from the cache or a fresh fetch. */
  onSource?: (source: 'cache' | 'fresh') => void;
};

// The organization catalog verifies the `kilo-api` audience, so it gets only a `kilo-api`
// token, never the gateway token the CLI container holds.
export async function fetchExecutableBenchmarkModelCatalog(
  env: BenchmarkBotTokenEnv,
  identity: BenchmarkIdentity,
  fetchImpl: typeof fetch = fetch,
  /** A `kilo-api` token the caller already minted, so one queue message mints it once. */
  mintedApiToken?: string,
  ctx?: SecretsExecutionContext,
  options: FetchExecutableBenchmarkCatalogOptions = {}
): Promise<z.infer<typeof BenchmarkModelCatalogSchema>> {
  const useCache =
    options.bypassCache !== true &&
    (options.cache === true || (options.cache === undefined && mintedApiToken === undefined));
  const bucket = useCache ? executableCatalogCacheBucket(fetchImpl) : null;
  const cacheKey = bucket ? executableCatalogCacheKey(env, identity, mintedApiToken, ctx) : '';
  if (bucket && !options.refresh) {
    const cached = bucket.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > Date.now()) {
        if (
          catalogCoversModels(cached.catalog, options.requiredModelIds, options.requiredModelPairs)
        ) {
          touchExecutableCatalogCacheEntry(bucket, cacheKey, cached);
          options.onSource?.('cache');
          return cached.catalog;
        }
      } else {
        bucket.delete(cacheKey);
      }
    }
  }
  const generation = executableCatalogCacheGeneration;
  const fillSequence = bucket ? beginExecutableCatalogFill(fetchImpl, cacheKey) : 0;
  const { benchmarkUserId, benchmarkOrgId } = identity;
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
  const parsed = BenchmarkModelCatalogSchema.parse(await response.json());
  const catalog = { data: parsed.data.filter(catalogModelIsBenchmarkEligible) };
  if (
    bucket &&
    generation === executableCatalogCacheGeneration &&
    executableCatalogCaches.get(fetchImpl) === bucket &&
    isLatestExecutableCatalogFill(fetchImpl, cacheKey, fillSequence)
  ) {
    touchExecutableCatalogCacheEntry(bucket, cacheKey, {
      catalog,
      expiresAt: Date.now() + EXECUTABLE_CATALOG_CACHE_TTL_MS,
    });
    while (bucket.size > EXECUTABLE_CATALOG_CACHE_MAX_ENTRIES) {
      const oldest = bucket.keys().next().value;
      if (oldest === undefined) break;
      bucket.delete(oldest);
    }
  }
  options.onSource?.('fresh');
  return catalog;
}
