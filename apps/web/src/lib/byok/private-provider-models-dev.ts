import * as z from 'zod';
import {
  BYOK_PRIVATE_MODEL_INTERNAL_ID_MAX_LENGTH,
  BYOK_PRIVATE_MODEL_NAME_MAX_LENGTH,
  BYOK_PRIVATE_PROVIDER_NAME_MAX_LENGTH,
  ByokPrivateModelBaseSchema,
  ByokPrivateModelIdSchema,
  VERTEX_MODEL_ID_PATTERN,
  type ByokPrivateBedrockEndpoint,
  type ByokPrivateModel,
  type ByokPrivateProviderReasoningFormat,
  type ByokPrivateVertexEndpoint,
  type ReasoningOption,
} from '@kilocode/db/schema-types';
import {
  parseAwsBedrockModelsDevModels,
  selectAwsBedrockModelsDevModels,
} from '@/lib/byok/private-provider-bedrock-models';
import {
  isUsableModelsDevModel,
  applyModelsDevPricing,
  loadModelsDevCatalog,
  normalizeRawModel,
  toRawModel,
  ModalitySchema,
  ModelsDevProviderSchema,
  type ModelsDevCatalog,
  type ModelsDevModel,
  type ModelsDevProvider,
  type RawModel,
} from '@/lib/providers/direct-byok/models-dev';
import {
  indexCatalogModelIdsByCanonicalId,
  mapModelsDevModelsToCatalogIds,
} from '@/lib/providers/direct-byok/sync-direct-byok';
import {
  selectGcpVertexModelsDevModels,
  toVertexInternalId,
} from '@/lib/byok/private-provider-vertex-models';
import { MAX_LISTED_MODELS } from '@/lib/byok/private-provider-models';
import { toByokPrivateModelId, uniqueModelId } from '@/lib/byok/private-provider-model-id';
import { listModelsDevPlaceholders } from '@/lib/byok/private-provider-models-dev-placeholders';
import type {
  ByokPrivateProviderModelsDevProposal,
  ImportedByokPrivateModel,
  ImportedModelGuess,
  ModelsDevProviderSummary,
  ProposedByokPrivateProviderDefinition,
} from '@/lib/byok/types';

const AMAZON_BEDROCK_ID = 'amazon-bedrock';
const GOOGLE_VERTEX_ID = 'google-vertex';
const GOOGLE_VERTEX_ANTHROPIC_ID = 'google-vertex-anthropic';

/** A proposal's private provider settings, without its name and models. */
type ProposedConnection = ProposedByokPrivateProviderDefinition extends infer Definition
  ? Definition extends unknown
    ? Omit<Definition, 'name' | 'models'>
    : never
  : never;

type Candidate = {
  /** The model's id in its models.dev provider entry. */
  sourceId: string;
  internalId: string;
  raw: RawModel;
  endpoint?: ByokPrivateBedrockEndpoint | ByokPrivateVertexEndpoint;
};

/** The settings of a standard private provider that follow from its AI SDK package. */
type SdkSettings = Omit<Extract<ProposedConnection, { type: 'standard' }>, 'type' | 'base_url'>;

/** Native Google credentials and locations aren't inferred by the generic importer. */
const NATIVE_GEMINI_SDKS: ReadonlySet<string> = new Set([
  '@ai-sdk/google',
  '@ai-sdk/google-vertex',
]);

/** The documented default API roots of well-known AI SDK packages. */
const SDK_DEFAULT_BASE_URLS: Readonly<Record<string, string>> = {
  '@ai-sdk/anthropic': 'https://api.anthropic.com/v1',
  '@ai-sdk/openai': 'https://api.openai.com/v1',
  '@ai-sdk/mistral': 'https://api.mistral.ai/v1',
  '@ai-sdk/xai': 'https://api.x.ai/v1',
  '@ai-sdk/groq': 'https://api.groq.com/openai/v1',
  '@ai-sdk/deepseek': 'https://api.deepseek.com',
  '@ai-sdk/gateway': 'https://ai-gateway.vercel.sh/v1',
  '@ai-sdk/cerebras': 'https://api.cerebras.ai/v1',
  '@ai-sdk/togetherai': 'https://api.together.xyz/v1',
  '@ai-sdk/deepinfra': 'https://api.deepinfra.com/v1/openai',
  '@ai-sdk/perplexity': 'https://api.perplexity.ai',
};

/**
 * The default API root of Azure OpenAI's AI SDK package, under the resource name placeholder that
 * models.dev names in the provider's environment variables.
 */
function azureDefaultBaseUrl(provider: ModelsDevProvider) {
  const resourceName = provider.env?.find(name => name.endsWith('_RESOURCE_NAME'));
  return `https://\${${resourceName ?? 'AZURE_RESOURCE_NAME'}}.openai.azure.com/openai/v1`;
}

function sdkDefaultBaseUrl(npm: string | undefined, provider: ModelsDevProvider) {
  if (npm === '@ai-sdk/azure') return azureDefaultBaseUrl(provider);
  return npm ? SDK_DEFAULT_BASE_URLS[npm] : undefined;
}

/**
 * Upstreams that speak OpenRouter's reasoning shape, or another than the `reasoning_content` that
 * most OpenAI-compatible upstreams use. `reasoning-details` sends OpenRouter's `reasoning` object
 * as is, which strict upstreams such as OpenAI's and Azure's reject. Mistral's reasoning models
 * need its thinking format, which the gateway applies only to models with the `reasoning` flag.
 */
const SDK_REASONING_FORMATS: Readonly<Record<string, ByokPrivateProviderReasoningFormat>> = {
  '@openrouter/ai-sdk-provider': 'reasoning-details',
  '@ai-sdk/gateway': 'reasoning-details',
  '@ai-sdk/groq': 'reasoning',
  '@ai-sdk/mistral': 'mistral-thinking',
};

const PROVIDER_REASONING_FORMATS: Readonly<Record<string, ByokPrivateProviderReasoningFormat>> = {
  openrouter: 'reasoning-details',
  groq: 'reasoning',
};

/**
 * The APIs an AI SDK package speaks, default first. OpenAI's and Azure's reasoning models
 * reject `max_tokens` over Chat Completions. Any other package is taken to speak Chat Completions.
 */
function getSdkSettings(providerId: string, npm: string | undefined): SdkSettings {
  const reasoning_format =
    (npm && SDK_REASONING_FORMATS[npm]) ||
    PROVIDER_REASONING_FORMATS[providerId] ||
    'reasoning-content';
  const settings = (
    api_kinds: SdkSettings['api_kinds'],
    send_max_completion_tokens = false
  ): SdkSettings => ({
    api_kinds,
    reasoning_format,
    send_max_completion_tokens,
  });
  switch (npm) {
    case '@ai-sdk/anthropic':
      return settings(['messages']);
    case '@ai-sdk/openai':
    case '@ai-sdk/azure':
      return settings(['responses', 'chat_completions'], true);
    case '@ai-sdk/gateway':
      return settings(['chat_completions', 'responses']);
    default:
      return settings(['chat_completions']);
  }
}

function stripTrailingSlashes(url: string) {
  return url.replace(/\/+$/, '');
}

/**
 * The standard private provider a models.dev provider becomes, with the APIs and settings of the AI
 * SDK package it is served through. Vertex connections are handled separately.
 */
function resolveGenericConnection(
  providerId: string,
  provider: ModelsDevProvider
): ProposedConnection | null {
  const { npm } = provider;
  if (npm && NATIVE_GEMINI_SDKS.has(npm)) return null;
  return {
    type: 'standard',
    base_url: stripTrailingSlashes(provider.api ?? sdkDefaultBaseUrl(npm, provider) ?? ''),
    ...getSdkSettings(providerId, npm),
  };
}

/**
 * Whether a model is served like its provider. A model with its own AI SDK package or API root
 * speaks another protocol or lives elsewhere, which one private provider cannot express.
 */
function isServedLikeProvider(provider: ModelsDevProvider, model: ModelsDevModel): boolean {
  const own = model.provider;
  if (!own?.npm) return true;
  if (own.npm !== provider.npm) return false;
  return !own.api || stripTrailingSlashes(own.api) === stripTrailingSlashes(provider.api ?? '');
}

function selectBedrockCandidates(provider: ModelsDevProvider): Candidate[] {
  return parseAwsBedrockModelsDevModels(provider).map(({ raw, endpoint }) => ({
    sourceId: raw.id,
    internalId: raw.id,
    raw,
    endpoint,
  }));
}

/**
 * Gemini keeps its models.dev id, which the gateway gives its publisher. The open and partner
 * models are stored as the OpenAI-compatible endpoint names them. Claude and Mistral ids become a
 * path segment of their `rawPredict` URLs, so they must match `VERTEX_MODEL_ID_PATTERN`.
 */
function selectVertexCandidates(provider: ModelsDevProvider): Candidate[] {
  return selectGcpVertexModelsDevModels(provider).flatMap(({ model, endpoint }): Candidate[] => {
    const internalId = toVertexInternalId(model.id, endpoint);
    return internalId ? [{ sourceId: model.id, internalId, raw: toRawModel(model), endpoint }] : [];
  });
}

/** models.dev's Claude-only Vertex provider. */
function selectVertexAnthropicCandidates(provider: ModelsDevProvider): Candidate[] {
  return Object.values(provider.models).flatMap<Candidate>(model =>
    isUsableModelsDevModel(model) && VERTEX_MODEL_ID_PATTERN.test(model.id)
      ? [
          {
            sourceId: model.id,
            internalId: model.id,
            raw: toRawModel(model),
            endpoint: 'raw-predict-messages',
          },
        ]
      : []
  );
}

function selectGenericCandidates(provider: ModelsDevProvider): Candidate[] {
  return Object.values(provider.models).flatMap(model =>
    isUsableModelsDevModel(model) && isServedLikeProvider(provider, model)
      ? [{ sourceId: model.id, internalId: model.id, raw: toRawModel(model) }]
      : []
  );
}

/** The private provider settings and importable models of a models.dev provider. */
function collectCandidates(
  providerId: string,
  provider: ModelsDevProvider
): { connection: ProposedConnection; candidates: Candidate[] } | null {
  let connection: ProposedConnection | null;
  let selected: Candidate[];
  switch (providerId) {
    case AMAZON_BEDROCK_ID:
      connection = { type: 'bedrock', region: '' };
      selected = selectBedrockCandidates(provider);
      break;
    // models.dev knows neither, so the form keeps its project and location (`global` by default).
    case GOOGLE_VERTEX_ID:
      connection = { type: 'vertex', project: '', location: '' };
      selected = selectVertexCandidates(provider);
      break;
    case GOOGLE_VERTEX_ANTHROPIC_ID:
      connection = { type: 'vertex', project: '', location: '' };
      selected = selectVertexAnthropicCandidates(provider);
      break;
    default:
      connection = resolveGenericConnection(providerId, provider);
      selected = connection ? selectGenericCandidates(provider) : [];
  }
  if (!connection) return null;
  const internalIds = new Set<string>();
  const candidates: Candidate[] = [];
  for (const candidate of selected) {
    if (candidates.length >= MAX_LISTED_MODELS) break;
    const { internalId } = candidate;
    if (
      internalIds.has(internalId) ||
      internalId.length > BYOK_PRIVATE_MODEL_INTERNAL_ID_MAX_LENGTH ||
      !toByokPrivateModelId(internalId)
    ) {
      continue;
    }
    internalIds.add(internalId);
    candidates.push(candidate);
  }
  return candidates.length > 0 ? { connection, candidates } : null;
}

/**
 * The credentials the provider's API most likely takes, one its type accepts: AWS keys for
 * Bedrock, a service account for Vertex, and the `x-api-key` header that Anthropic's Messages API
 * expects; otherwise a Bearer key.
 */
function suggestCredentialsType(
  connection: ProposedConnection
): ByokPrivateProviderModelsDevProposal['credentials_type'] {
  switch (connection.type) {
    case 'bedrock':
      return 'aws_bedrock';
    case 'vertex':
      return 'service_account';
    case 'standard':
      return connection.api_kinds.includes('messages') ? 'x-api-key' : 'api_key';
  }
}

function parseProvider(entry: unknown): ModelsDevProvider | null {
  const parsed = ModelsDevProviderSchema.safeParse(entry);
  return parsed.success ? parsed.data : null;
}

/**
 * The fields of a provider summary need only shallow validation: pricing and reasoning options
 * are never read, so their expensive schemas and transforms are skipped.
 */
const ModelsDevSummaryModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  reasoning: z.boolean().optional(),
  status: z.enum(['alpha', 'beta', 'deprecated']).optional().catch(undefined),
  limit: z
    .object({
      context: z.number().optional(),
      output: z.number().optional(),
    })
    .optional(),
  modalities: z
    .object({
      input: z.array(ModalitySchema).optional(),
      output: z.array(ModalitySchema).optional(),
    })
    .optional(),
  tool_call: z.boolean().optional(),
  provider: z
    .object({ npm: z.string().optional(), api: z.string().optional() })
    .optional()
    .catch(undefined),
  canonical_model_id: z.string().optional().catch(undefined),
});

const ModelsDevSummaryProviderSchema = z.object({
  name: z.string().optional().catch(undefined),
  npm: z.string().optional().catch(undefined),
  api: z.string().optional().catch(undefined),
  env: z.array(z.string()).optional().catch(undefined),
  models: z.record(z.string(), ModelsDevSummaryModelSchema),
});

function parseProviderSummary(entry: unknown): ModelsDevProvider | null {
  const parsed = ModelsDevSummaryProviderSchema.safeParse(entry);
  return parsed.success ? parsed.data : null;
}

function* bedrockModelInternalIds(provider: ModelsDevProvider): Generator<string> {
  for (const { id } of selectAwsBedrockModelsDevModels(provider)) yield id;
}

function* vertexModelInternalIds(provider: ModelsDevProvider): Generator<string> {
  for (const { model, endpoint } of selectGcpVertexModelsDevModels(provider)) {
    const internalId = toVertexInternalId(model.id, endpoint);
    if (internalId) yield internalId;
  }
}

function* vertexAnthropicModelInternalIds(provider: ModelsDevProvider): Generator<string> {
  for (const model of Object.values(provider.models)) {
    if (isUsableModelsDevModel(model) && VERTEX_MODEL_ID_PATTERN.test(model.id)) yield model.id;
  }
}

function* genericModelInternalIds(provider: ModelsDevProvider): Generator<string> {
  for (const model of Object.values(provider.models)) {
    if (isUsableModelsDevModel(model) && isServedLikeProvider(provider, model)) yield model.id;
  }
}

function countProviderModels(providerId: string, provider: ModelsDevProvider): number | null {
  let internalIds: Iterable<string>;
  switch (providerId) {
    case AMAZON_BEDROCK_ID:
      internalIds = bedrockModelInternalIds(provider);
      break;
    case GOOGLE_VERTEX_ID:
      internalIds = vertexModelInternalIds(provider);
      break;
    case GOOGLE_VERTEX_ANTHROPIC_ID:
      internalIds = vertexAnthropicModelInternalIds(provider);
      break;
    default:
      if (!resolveGenericConnection(providerId, provider)) return null;
      internalIds = genericModelInternalIds(provider);
  }
  const seen = new Set<string>();
  let count = 0;
  for (const internalId of internalIds) {
    if (count >= MAX_LISTED_MODELS) break;
    if (
      seen.has(internalId) ||
      internalId.length > BYOK_PRIVATE_MODEL_INTERNAL_ID_MAX_LENGTH ||
      !toByokPrivateModelId(internalId)
    ) {
      continue;
    }
    seen.add(internalId);
    count++;
  }
  return count > 0 ? count : null;
}

function computeProviderSummaries(catalog: ModelsDevCatalog): ModelsDevProviderSummary[] {
  const summaries: ModelsDevProviderSummary[] = [];
  for (const [id, entry] of Object.entries(catalog)) {
    const provider = parseProviderSummary(entry);
    if (!provider) continue;
    const modelCount = countProviderModels(id, provider);
    if (modelCount === null) continue;
    summaries.push({
      id,
      name: (provider.name?.trim() || id).slice(0, BYOK_PRIVATE_PROVIDER_NAME_MAX_LENGTH),
      model_count: modelCount,
    });
  }
  return summaries.sort(
    (a, b) =>
      a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id)
  );
}

export const MODELS_DEV_CATALOG_CACHE_TTL_MS = 5 * 60_000;

type LoadedCatalogCacheEntry = {
  catalog: ModelsDevCatalog;
  expiresAt: number;
};

// A single parsed catalog is retained so private-provider requests share its identity, letting
// the canonical ID index cache hit instead of rebuilding on every proposal. Invalidation prevents
// an in-flight load from repopulating the cache after a refresh.
let loadedCatalogCache: LoadedCatalogCacheEntry | null = null;
let loadedCatalogInFlight: {
  generation: number;
  promise: Promise<ModelsDevCatalog>;
} | null = null;
let loadedCatalogGeneration = 0;

/** Drops the cached models.dev catalog, including any in-flight load's result. */
export function invalidateModelsDevCatalogCache() {
  loadedCatalogGeneration += 1;
  loadedCatalogCache = null;
  loadedCatalogInFlight = null;
}

/**
 * The stored models.dev catalog, shared across private-provider requests so repeated proposals
 * reuse the parsed catalog and its canonical ID index. Concurrent loads share one read, and
 * rejected loads are not cached.
 */
export async function loadModelsDevCatalogForPrivateProvider(
  loadCatalog: () => Promise<ModelsDevCatalog> = loadModelsDevCatalog
): Promise<ModelsDevCatalog> {
  const now = Date.now();
  if (loadedCatalogCache) {
    if (loadedCatalogCache.expiresAt > now) return loadedCatalogCache.catalog;
    loadedCatalogCache = null;
  }
  const generation = loadedCatalogGeneration;
  const inFlight = loadedCatalogInFlight;
  if (inFlight && inFlight.generation === generation) {
    return inFlight.promise;
  }
  const promise = loadCatalog();
  const inFlightEntry = { generation, promise };
  loadedCatalogInFlight = inFlightEntry;
  try {
    const catalog = await promise;
    if (generation === loadedCatalogGeneration) {
      loadedCatalogCache = {
        catalog,
        expiresAt: Date.now() + MODELS_DEV_CATALOG_CACHE_TTL_MS,
      };
    }
    return catalog;
  } finally {
    if (loadedCatalogInFlight === inFlightEntry) {
      loadedCatalogInFlight = null;
    }
  }
}

export const MODELS_DEV_PROVIDER_SUMMARIES_CACHE_MAX_ENTRIES = 16;
export const MODELS_DEV_PROVIDER_SUMMARIES_CACHE_TTL_MS = 5 * 60_000;

type ProviderSummariesCacheEntry = {
  summaries: ModelsDevProviderSummary[];
  expiresAt: number;
};

type ProviderSummaryCacheEntry = ProviderSummariesCacheEntry & {
  catalogRef: WeakRef<ModelsDevCatalog>;
};

// Keyed weakly by catalog so catalogs are collected once their caller drops them, and ordered
// oldest to newest so the cache stays bounded to MODELS_DEV_PROVIDER_SUMMARIES_CACHE_MAX_ENTRIES.
let providerSummaryCache = new WeakMap<ModelsDevCatalog, ProviderSummaryCacheEntry>();
const providerSummaryCacheOrder = new Set<ProviderSummaryCacheEntry>();
let providerSummariesGeneration = 0;
let loadedProviderSummaryCache: ProviderSummariesCacheEntry | null = null;
let loadedProviderSummaryInFlight: {
  generation: number;
  promise: Promise<ModelsDevProviderSummary[]>;
} | null = null;

function cloneSummaries(
  summaries: ReadonlyArray<ModelsDevProviderSummary>
): ModelsDevProviderSummary[] {
  return summaries.map(summary => ({ ...summary }));
}

function touchProviderSummaryCacheEntry(entry: ProviderSummaryCacheEntry) {
  providerSummaryCacheOrder.delete(entry);
  providerSummaryCacheOrder.add(entry);
}

function pruneExpiredProviderSummaryCacheEntries(now: number) {
  for (const entry of providerSummaryCacheOrder) {
    if (entry.expiresAt > now) continue;
    providerSummaryCacheOrder.delete(entry);
    const catalog = entry.catalogRef.deref();
    if (catalog) providerSummaryCache.delete(catalog);
  }
}

/** Drops every cached models.dev provider summary, including any in-flight load's result. */
export function invalidateModelsDevProviderSummariesCache() {
  providerSummariesGeneration += 1;
  providerSummaryCache = new WeakMap();
  providerSummaryCacheOrder.clear();
  loadedProviderSummaryCache = null;
  loadedProviderSummaryInFlight = null;
}

/** The models.dev providers that a private provider can be proposed from, by name. */
export function listModelsDevProvidersForPrivateProvider(
  catalog: ModelsDevCatalog
): ModelsDevProviderSummary[] {
  const now = Date.now();
  const cached = providerSummaryCache.get(catalog);
  if (cached) {
    if (cached.expiresAt > now) {
      // Refresh recency for LRU eviction.
      touchProviderSummaryCacheEntry(cached);
      return cloneSummaries(cached.summaries);
    }
    providerSummaryCache.delete(catalog);
    providerSummaryCacheOrder.delete(cached);
  }
  const summaries = computeProviderSummaries(catalog);
  pruneExpiredProviderSummaryCacheEntries(now);
  if (providerSummaryCacheOrder.size >= MODELS_DEV_PROVIDER_SUMMARIES_CACHE_MAX_ENTRIES) {
    const oldest = providerSummaryCacheOrder.values().next().value;
    if (oldest) {
      providerSummaryCacheOrder.delete(oldest);
      const oldestCatalog = oldest.catalogRef.deref();
      if (oldestCatalog) providerSummaryCache.delete(oldestCatalog);
    }
  }
  const entry: ProviderSummaryCacheEntry = {
    summaries,
    expiresAt: now + MODELS_DEV_PROVIDER_SUMMARIES_CACHE_TTL_MS,
    catalogRef: new WeakRef(catalog),
  };
  providerSummaryCache.set(catalog, entry);
  providerSummaryCacheOrder.add(entry);
  return cloneSummaries(summaries);
}

/**
 * The models.dev provider summaries from the stored catalog, caching only the compact summaries.
 * Concurrent loads share one catalog read, and rejected loads are not cached.
 */
export async function loadModelsDevProvidersForPrivateProvider(
  loadCatalog: () => Promise<ModelsDevCatalog> = loadModelsDevCatalogForPrivateProvider
): Promise<ModelsDevProviderSummary[]> {
  const now = Date.now();
  if (loadedProviderSummaryCache) {
    if (loadedProviderSummaryCache.expiresAt > now) {
      return cloneSummaries(loadedProviderSummaryCache.summaries);
    }
    loadedProviderSummaryCache = null;
  }
  const generation = providerSummariesGeneration;
  const inFlight = loadedProviderSummaryInFlight;
  if (inFlight && inFlight.generation === generation) {
    return cloneSummaries(await inFlight.promise);
  }
  const promise = loadCatalog().then(computeProviderSummaries);
  const inFlightEntry = { generation, promise };
  loadedProviderSummaryInFlight = inFlightEntry;
  try {
    const summaries = await promise;
    if (generation === providerSummariesGeneration) {
      loadedProviderSummaryCache = {
        summaries,
        expiresAt: Date.now() + MODELS_DEV_PROVIDER_SUMMARIES_CACHE_TTL_MS,
      };
    }
    return cloneSummaries(summaries);
  } finally {
    if (loadedProviderSummaryInFlight === inFlightEntry) {
      loadedProviderSummaryInFlight = null;
    }
  }
}

export const MODELS_DEV_CANONICAL_ID_INDEX_CACHE_MAX_ENTRIES = 16;
export const MODELS_DEV_CANONICAL_ID_INDEX_CACHE_TTL_MS = 5 * 60_000;

type CanonicalIdIndexCacheEntry = {
  index: ReadonlyMap<string, string>;
  expiresAt: number;
  catalogRef: WeakRef<ModelsDevCatalog>;
};

// Keyed weakly by catalog so catalogs are collected once their caller drops them, and ordered
// oldest to newest so the cache stays bounded to MODELS_DEV_CANONICAL_ID_INDEX_CACHE_MAX_ENTRIES.
let canonicalIdIndexCache = new WeakMap<ModelsDevCatalog, CanonicalIdIndexCacheEntry>();
const canonicalIdIndexCacheOrder = new Set<CanonicalIdIndexCacheEntry>();

function touchCanonicalIdIndexCacheEntry(entry: CanonicalIdIndexCacheEntry) {
  canonicalIdIndexCacheOrder.delete(entry);
  canonicalIdIndexCacheOrder.add(entry);
}

function pruneExpiredCanonicalIdIndexCacheEntries(now: number) {
  for (const entry of canonicalIdIndexCacheOrder) {
    if (entry.expiresAt > now) continue;
    canonicalIdIndexCacheOrder.delete(entry);
    const catalog = entry.catalogRef.deref();
    if (catalog) canonicalIdIndexCache.delete(catalog);
  }
}

/** Drops every cached models.dev canonical ID index. */
export function invalidateModelsDevCanonicalIdIndexCache() {
  canonicalIdIndexCache = new WeakMap();
  canonicalIdIndexCacheOrder.clear();
}

function catalogModelIdsByCanonicalId(catalog: ModelsDevCatalog): ReadonlyMap<string, string> {
  const now = Date.now();
  const cached = canonicalIdIndexCache.get(catalog);
  if (cached) {
    if (cached.expiresAt > now) {
      touchCanonicalIdIndexCacheEntry(cached);
      return cached.index;
    }
    canonicalIdIndexCache.delete(catalog);
    canonicalIdIndexCacheOrder.delete(cached);
  }
  const index = indexCatalogModelIdsByCanonicalId(catalog);
  pruneExpiredCanonicalIdIndexCacheEntries(now);
  if (canonicalIdIndexCacheOrder.size >= MODELS_DEV_CANONICAL_ID_INDEX_CACHE_MAX_ENTRIES) {
    const oldest = canonicalIdIndexCacheOrder.values().next().value;
    if (oldest) {
      canonicalIdIndexCacheOrder.delete(oldest);
      const oldestCatalog = oldest.catalogRef.deref();
      if (oldestCatalog) canonicalIdIndexCache.delete(oldestCatalog);
    }
  }
  const entry: CanonicalIdIndexCacheEntry = {
    index,
    expiresAt: now + MODELS_DEV_CANONICAL_ID_INDEX_CACHE_TTL_MS,
    catalogRef: new WeakRef(catalog),
  };
  canonicalIdIndexCache.set(catalog, entry);
  canonicalIdIndexCacheOrder.add(entry);
  return index;
}

/**
 * Public model ids: a model that models.dev maps to a Kilo catalog model keeps that id when
 * private providers may serve it, and no earlier model has it; every other model gets the id of
 * its upstream id.
 */
async function assignPublicIds(
  candidates: ReadonlyArray<Candidate>,
  catalogIds: ReadonlyMap<string, string>,
  isServableCatalogModelId: (id: string) => Promise<boolean>
): Promise<string[]> {
  const distinctCatalogIds = [
    ...new Set(
      candidates.flatMap(({ sourceId }) => {
        const catalogId = catalogIds.get(sourceId);
        return catalogId && ByokPrivateModelIdSchema.safeParse(catalogId).success
          ? [catalogId]
          : [];
      })
    ),
  ];
  const servable = new Set(
    (
      await Promise.all(
        distinctCatalogIds.map(async id => ((await isServableCatalogModelId(id)) ? id : null))
      )
    ).filter((id): id is string => id !== null)
  );

  const taken = new Set<string>();
  const ids: Array<string | undefined> = candidates.map(({ sourceId }) => {
    const catalogId = catalogIds.get(sourceId);
    if (!catalogId || !servable.has(catalogId) || taken.has(catalogId)) return undefined;
    taken.add(catalogId);
    return catalogId;
  });
  return candidates.map(({ internalId }, index) => {
    const id = ids[index];
    if (id) return id;
    const unique = uniqueModelId(toByokPrivateModelId(internalId) ?? internalId, taken);
    taken.add(unique);
    return unique;
  });
}

function positiveLimit(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * The reasoning options models.dev states for a model, as direct BYOK's models.dev sync keeps them
 * (`toRawModel`), when a private model can store them; otherwise the gateway guesses from the id.
 */
function storableReasoningOptions(
  options: ReasoningOption[] | undefined
): Pick<ByokPrivateModel, 'reasoning_options'> | undefined {
  const parsed = ByokPrivateModelBaseSchema.shape.reasoning_options.safeParse(options);
  return parsed.success && parsed.data ? { reasoning_options: parsed.data } : undefined;
}

/**
 * An initial private provider configuration from a models.dev provider, for a form to start from.
 * A base URL may hold `${NAME}` templates (see `placeholders`) or be empty when models.dev does not
 * know the API root; the Bedrock region and Google Cloud project are left for the user. Models
 * whose own AI SDK package or API root differs from the provider's are left out. Returns null for
 * a provider that is unknown or has no importable model. Nothing is stored and no credentials are
 * used.
 */
export async function proposeByokPrivateProviderFromModelsDev(
  catalog: ModelsDevCatalog,
  providerId: string,
  options: {
    isServableCatalogModelId: (id: string) => Promise<boolean>;
    pricingCatalog?: ModelsDevCatalog | null;
  }
): Promise<ByokPrivateProviderModelsDevProposal | null> {
  if (!Object.hasOwn(catalog, providerId)) return null;
  const provider = parseProvider(catalog[providerId]);
  if (provider) applyModelsDevPricing(provider, providerId, options.pricingCatalog);
  const collected = provider && collectCandidates(providerId, provider);
  if (!provider || !collected) return null;
  const { connection, candidates } = collected;

  const catalogIds = mapModelsDevModelsToCatalogIds(
    provider,
    catalogModelIdsByCanonicalId(catalog)
  );
  const ids = await assignPublicIds(candidates, catalogIds, options.isServableCatalogModelId);

  const models = candidates.map(
    ({ raw, internalId, endpoint }, index): ImportedByokPrivateModel => {
      // models.dev states an unknown limit as 0 for some models; the defaults apply instead.
      const contextLength = positiveLimit(raw.context_length);
      const maxCompletionTokens = positiveLimit(raw.max_completion_tokens);
      const normalized = normalizeRawModel({
        ...raw,
        context_length: contextLength,
        max_completion_tokens: maxCompletionTokens,
      });
      const guessed: ImportedModelGuess[] = [
        ...(raw.name?.trim() ? [] : (['name'] as const)),
        ...(contextLength === undefined ? (['context_length'] as const) : []),
        ...(maxCompletionTokens === undefined ? (['max_completion_tokens'] as const) : []),
      ];
      const name = normalized.name.trim().slice(0, BYOK_PRIVATE_MODEL_NAME_MAX_LENGTH);
      return {
        id: ids[index],
        internal_id: internalId,
        ...(name && { name }),
        ...(normalized.flags && { flags: normalized.flags }),
        ...(normalized.pricing && { pricing: normalized.pricing }),
        context_length: normalized.context_length,
        max_completion_tokens: normalized.max_completion_tokens,
        ...(guessed.length > 0 && { guessed }),
        ...(normalized.flags?.includes('reasoning') &&
          storableReasoningOptions(normalized.reasoning_options)),
        ...(endpoint && { endpoint }),
      };
    }
  );

  return {
    credentials_type: suggestCredentialsType(connection),
    definition: {
      ...connection,
      name: (provider.name?.trim() || providerId).slice(0, BYOK_PRIVATE_PROVIDER_NAME_MAX_LENGTH),
      models,
    },
    placeholders: listModelsDevPlaceholders(['base_url' in connection ? connection.base_url : '']),
  };
}
