import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { DEFAULT_SECURITY_MODEL } from '@kilocode/worker-utils/security-auto-analysis-policy';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import { logger } from './logger.js';

const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_ATTEMPTS = 2;
const MAX_MESSAGES_OUTPUT_TOKENS = 16_000;
export const CATALOG_CACHE_TTL_MS = 30_000;
export const CATALOG_FAILURE_CACHE_TTL_MS = 5_000;
export const CATALOG_CACHE_MAX_ENTRIES = 64;
export const CATALOG_IN_FLIGHT_MAX_ENTRIES = 64;

export { DEFAULT_SECURITY_MODEL };

const CatalogEnvelopeSchema = z.object({ data: z.array(z.unknown()) });

const CatalogModelSchema = z.object({
  opencode: z
    .object({ ai_sdk_provider: z.string().nullish().catch(undefined) })
    .nullish()
    .catch(undefined),
  top_provider: z
    .object({ max_completion_tokens: z.number().int().positive().nullish().catch(undefined) })
    .nullish()
    .catch(undefined),
});

const CatalogEntrySchema = CatalogModelSchema.extend({ id: z.string() });

type CatalogEntry = z.infer<typeof CatalogEntrySchema>;

type CachedCatalog = {
  entries: CatalogEntry[];
  expiresAt: number;
};

type CachedCatalogFailure = {
  expiresAt: number;
};

const catalogCache = new Map<string, CachedCatalog>();
const catalogFailureCache = new Map<string, CachedCatalogFailure>();
const inFlightCatalogFetches = new Map<string, Promise<CatalogEntry[] | null>>();
let catalogCacheGeneration = 0;

/** Clears cached catalogs and prevents in-flight fetches from repopulating them. */
export function invalidateGatewayCatalogCache(): void {
  catalogCache.clear();
  catalogFailureCache.clear();
  inFlightCatalogFetches.clear();
  catalogCacheGeneration += 1;
}

const ORGANIZATION_ID_HEADER = 'x-kilocode-organizationid';

function readOrganizationId(headers: Record<string, string>): string | null {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === ORGANIZATION_ID_HEADER) return value ? value.toLowerCase() : null;
  }
  return null;
}

function getCatalogCacheKey(connection: GatewayConnection): string | null {
  if (!connection.payerUserId) return null;
  return JSON.stringify([
    connection.backendBaseUrl,
    connection.payerUserId,
    readOrganizationId(connection.headers),
  ]);
}

/** Returns `undefined` on a miss, `null` for a cached transient failure, or the entries. */
function readCachedCatalog(key: string, now: number): CatalogEntry[] | null | undefined {
  const failure = catalogFailureCache.get(key);
  if (failure) {
    if (failure.expiresAt <= now) {
      catalogFailureCache.delete(key);
    } else {
      // Refresh insertion order so the least recently used entry is evicted first.
      catalogFailureCache.delete(key);
      catalogFailureCache.set(key, failure);
      return null;
    }
  }
  const cached = catalogCache.get(key);
  if (!cached) return undefined;
  if (cached.expiresAt <= now) {
    catalogCache.delete(key);
    return undefined;
  }
  // Refresh insertion order so the least recently used entry is evicted first.
  catalogCache.delete(key);
  catalogCache.set(key, cached);
  return cached.entries;
}

function pruneCache<T extends { expiresAt: number }>(cache: Map<string, T>, now: number): void {
  for (const [cachedKey, cached] of cache) {
    if (cached.expiresAt <= now) cache.delete(cachedKey);
  }
  while (cache.size > CATALOG_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function writeCachedCatalog(
  key: string,
  entries: CatalogEntry[] | null,
  now: number,
  ttlMs: number
): void {
  catalogCache.delete(key);
  catalogFailureCache.delete(key);
  if (entries === null) {
    catalogFailureCache.set(key, { expiresAt: now + ttlMs });
    pruneCache(catalogFailureCache, now);
    return;
  }
  catalogCache.set(key, { entries, expiresAt: now + ttlMs });
  pruneCache(catalogCache, now);
}

export type GatewayCatalog = readonly CatalogEntry[];

export type GatewayApi = 'chat_completions' | 'messages' | 'responses';

export type GatewayConnection = {
  backendBaseUrl: string;
  authToken: string;
  /** Sent with the catalog and the model request, so both resolve the same payer. */
  headers: Record<string, string>;
  /** Stable payer identity used to scope cached catalogs; omitted callers do not use the cache. */
  payerUserId?: string;
};

export type GatewayModel = {
  api: GatewayApi;
  model: string;
  languageModel: LanguageModel;
  maxOutputTokens: number | undefined;
  catalog: GatewayCatalog | null;
};

class CatalogStatusError extends Error {
  constructor(readonly status: number) {
    super(`Model catalog returned ${status}`);
  }
}

async function fetchCatalog(connection: GatewayConnection): Promise<CatalogEntry[]> {
  const response = await fetch(`${connection.backendBaseUrl}/api/openrouter/models`, {
    headers: { ...connection.headers, Authorization: `Bearer ${connection.authToken}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new CatalogStatusError(response.status);
  }
  const envelope = CatalogEnvelopeSchema.parse(await response.json());
  const entries: CatalogEntry[] = [];
  for (const candidate of envelope.data) {
    const parsed = CatalogEntrySchema.safeParse(candidate);
    if (parsed.success) {
      entries.push(parsed.data);
      continue;
    }
    const candidateId =
      typeof candidate === 'object' && candidate !== null
        ? (candidate as { id?: unknown }).id
        : undefined;
    if (typeof candidateId !== 'string') throw parsed.error;
    // Optional metadata in CatalogModelSchema uses `.catch(undefined)`, so this branch is only
    // reached when the id is missing or not a string, which rejects the catalog like before.
  }
  return entries;
}

async function fetchCatalogWithRetries(
  model: string,
  connection: GatewayConnection
): Promise<{ entries: CatalogEntry[] | null; transientFailure: boolean }> {
  for (let attempt = 1; ; attempt++) {
    try {
      const entries = await fetchCatalog(connection);
      return { entries, transientFailure: false };
    } catch (error) {
      const isRefusal =
        error instanceof CatalogStatusError && error.status < 500 && error.status !== 429;
      if (!isRefusal && attempt < CATALOG_ATTEMPTS) continue;
      logger.warn('Model catalog unavailable, using Chat Completions', {
        model,
        attempts: attempt,
        error: error instanceof Error ? error.message : String(error),
      });
      return { entries: null, transientFailure: !isRefusal };
    }
  }
}

/** The caller's catalog entries, or null when the catalog cannot be read. */
async function readCatalog(
  model: string,
  connection: GatewayConnection
): Promise<CatalogEntry[] | null> {
  const cacheKey = getCatalogCacheKey(connection);
  if (cacheKey !== null) {
    const cached = readCachedCatalog(cacheKey, Date.now());
    if (cached !== undefined) return cached;
  }

  const generation = catalogCacheGeneration;
  const inFlightKey = cacheKey !== null ? `${generation}:${cacheKey}` : null;

  const fetchAndStore = async (): Promise<CatalogEntry[] | null> => {
    const { entries, transientFailure } = await fetchCatalogWithRetries(model, connection);
    if (cacheKey !== null && catalogCacheGeneration === generation) {
      if (entries !== null) {
        writeCachedCatalog(cacheKey, entries, Date.now(), CATALOG_CACHE_TTL_MS);
      } else if (transientFailure) {
        writeCachedCatalog(cacheKey, null, Date.now(), CATALOG_FAILURE_CACHE_TTL_MS);
      }
    }
    return entries;
  };

  if (inFlightKey === null) return fetchAndStore();

  const existing = inFlightCatalogFetches.get(inFlightKey);
  if (existing) return existing;

  if (inFlightCatalogFetches.size >= CATALOG_IN_FLIGHT_MAX_ENTRIES) {
    return fetchAndStore();
  }

  const promise = fetchAndStore();
  // `fetchCatalog` runs synchronously until its first await, so an invalidation triggered during
  // that call must prevent this promise from joining the new generation's in-flight entries.
  if (catalogCacheGeneration === generation) {
    inFlightCatalogFetches.set(inFlightKey, promise);
    void promise.finally(() => {
      if (inFlightCatalogFetches.get(inFlightKey) === promise) {
        inFlightCatalogFetches.delete(inFlightKey);
      }
    });
  }
  return promise;
}

type ResolvedCatalogModel = {
  model: string;
  entry: CatalogEntry | null;
  catalog: GatewayCatalog | null;
};

async function resolveCatalogModel(
  model: string,
  connection: GatewayConnection,
  prefetchedCatalog?: GatewayCatalog | null
): Promise<ResolvedCatalogModel> {
  const catalog =
    prefetchedCatalog !== undefined ? prefetchedCatalog : await readCatalog(model, connection);
  if (catalog === null) return { model, entry: null, catalog: null };
  const entry = catalog.find(candidate => candidate.id === model) ?? null;
  if (entry) return { model, entry, catalog };
  if (model === DEFAULT_SECURITY_MODEL) {
    logger.warn('Model is not in the catalog, using Chat Completions', { model });
    return { model, entry: null, catalog };
  }
  const fallbackEntry = catalog.find(candidate => candidate.id === DEFAULT_SECURITY_MODEL) ?? null;
  logger.warn('Configured model is not in the catalog, using the default model', {
    configured_model: model,
    fallback_model: DEFAULT_SECURITY_MODEL,
    fallback_listed: fallbackEntry !== null,
  });
  return { model: DEFAULT_SECURITY_MODEL, entry: fallbackEntry, catalog };
}

/** Resolves a configured slug and returns the live catalog snapshot used for resolution. */
export async function resolveGatewayModelWithCatalog(
  model: string,
  connection: GatewayConnection,
  prefetchedCatalog?: GatewayCatalog | null
): Promise<{ model: string; catalog: GatewayCatalog | null }> {
  const resolved = await resolveCatalogModel(model, connection, prefetchedCatalog);
  return { model: resolved.model, catalog: resolved.catalog };
}

/** Resolves a configured slug to a model the live catalog lists, falling back to the default. */
export async function resolveGatewayModelSlug(
  model: string,
  connection: GatewayConnection,
  prefetchedCatalog?: GatewayCatalog | null
): Promise<string> {
  return (await resolveCatalogModel(model, connection, prefetchedCatalog)).model;
}

/** Like Kilo clients, treats a value without a known provider (such as `google`) as the default. */
function getApi(aiSdkProvider: string | null | undefined): GatewayApi {
  switch (aiSdkProvider) {
    case 'anthropic':
      return 'messages';
    case 'openai':
      return 'responses';
    default:
      return 'chat_completions';
  }
}

/**
 * Builds the model with the AI SDK provider that the caller's catalog names for it
 * (`opencode.ai_sdk_provider`), so the request uses an API that its route supports.
 */
export async function createGatewayModel(
  model: string,
  connection: GatewayConnection,
  prefetchedCatalog?: GatewayCatalog | null
): Promise<GatewayModel> {
  const resolved = await resolveCatalogModel(model, connection, prefetchedCatalog);
  const api = getApi(resolved.entry?.opencode?.ai_sdk_provider);
  const { authToken, headers } = connection;
  const baseURL = `${connection.backendBaseUrl}/api/openrouter`;
  switch (api) {
    case 'messages':
      return {
        api,
        model: resolved.model,
        languageModel: createAnthropic({ baseURL, headers, authToken })(resolved.model),
        // The Messages API requires a limit, and the SDK's 4096 for models it does not know can be
        // used up by reasoning alone.
        maxOutputTokens: Math.min(
          resolved.entry?.top_provider?.max_completion_tokens ?? MAX_MESSAGES_OUTPUT_TOKENS,
          MAX_MESSAGES_OUTPUT_TOKENS
        ),
        catalog: resolved.catalog,
      };
    case 'responses':
      return {
        api,
        model: resolved.model,
        languageModel: createOpenAI({ baseURL, headers, apiKey: authToken }).responses(
          resolved.model
        ),
        maxOutputTokens: undefined,
        catalog: resolved.catalog,
      };
    case 'chat_completions':
      return {
        api,
        model: resolved.model,
        languageModel: createOpenAICompatible({
          name: 'kilo',
          baseURL,
          headers,
          apiKey: authToken,
        }).chatModel(resolved.model),
        maxOutputTokens: undefined,
        catalog: resolved.catalog,
      };
  }
}
