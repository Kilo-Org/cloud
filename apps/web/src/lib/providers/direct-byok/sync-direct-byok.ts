import * as z from 'zod';
import type {
  DirectByokModel,
  StaticDirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import { directByokProviderList } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/direct-byok-definitions';
import type { DirectUserByokInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { direct_byok_model_lists } from '@kilocode/db/schema';
import {
  assertMinimumCount,
  getMetadata,
  type MetadataSource,
} from '@kilocode/web-shared/lib/ai-gateway/metadata-cache';
import {
  ModalitySchema,
  applyModelsDevPricing,
  loadModelsDevPricingCatalog,
  modelsDevPricingSource,
  ModelsDevProviderSchema,
  loadModelsDevCatalog,
  modelsDevCatalogSource,
  isUsableModelsDevModel,
  normalizeRawModel,
  preferredCanonicalModelId,
  shortenDisplayName,
  supportedReasoningOptions,
  toRawModel,
  type ModelsDevCatalog,
  type ModelsDevProvider,
  type RawModel,
} from './models-dev';
import { recordSyncCompleted } from '@/lib/providers/sync-state';
import { captureException } from '@sentry/nextjs';
import { removeUnsupportedByokKeys } from './remove-unsupported-byok-keys';

const OpenAICompatibleModelsResponseSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      name: z.string().optional(),
      context_length: z.number().nullish(),
      max_model_len: z.number().optional(),
      max_output_length: z.number().optional(),
      input_modalities: z.array(ModalitySchema).optional(),
      supported_features: z.array(z.string()).optional(),
    })
  ),
});

type OpenAICompatibleModelsResponse = z.infer<typeof OpenAICompatibleModelsResponseSchema>;

function openAICompatibleModelsSource(url: string): MetadataSource<OpenAICompatibleModelsResponse> {
  return {
    url,
    parse: raw => {
      const parsed = OpenAICompatibleModelsResponseSchema.parse(raw);
      assertMinimumCount(url, parsed.data.length, 1);
      return parsed;
    },
  };
}

const MODELS_DEV_OPENROUTER_ID = 'openrouter';

type SyncContext = {
  getModelsDevCatalog(): Promise<ModelsDevCatalog>;
  pricingCatalog: Promise<ModelsDevCatalog | null>;
  getCatalogModelIdsByCanonicalId(): Promise<ReadonlyMap<string, string>>;
};

type ProviderFetcher = {
  providerId: DirectUserByokInferenceProviderId;
  modelsDevId: string;
  metadataSources: ReadonlyArray<MetadataSource<unknown>>;
  fetch(ctx: SyncContext): Promise<RawModel[]>;
};

function openAICompatibleFetcher(options: {
  providerId: DirectUserByokInferenceProviderId;
  modelsDevId: string;
  url: string;
}): ProviderFetcher {
  const metadataSource = openAICompatibleModelsSource(options.url);
  return {
    providerId: options.providerId,
    modelsDevId: options.modelsDevId,
    metadataSources: [metadataSource],
    async fetch() {
      return toOpenAICompatibleRawModels(await getMetadata(metadataSource, readDb));
    },
  };
}

export function parseOpenAICompatibleProviderModels(entry: unknown): RawModel[] {
  return toOpenAICompatibleRawModels(OpenAICompatibleModelsResponseSchema.parse(entry));
}

function toOpenAICompatibleRawModels(parsed: OpenAICompatibleModelsResponse): RawModel[] {
  return parsed.data
    .filter(model => !model.supported_features || model.supported_features.includes('tools'))
    .map(model => ({
      id: model.id,
      name: shortenDisplayName(model.name),
      context_length: model.context_length ?? model.max_model_len,
      max_completion_tokens: model.max_output_length,
      input_modalities: model.input_modalities,
      flags: ['reasoning'],
    }));
}

export function parseModelsDevProviderModels(
  entry: unknown,
  availableModelIds?: ReadonlySet<string>
): RawModel[] {
  const provider = ModelsDevProviderSchema.parse(entry);
  return Object.values(provider.models)
    .filter(
      model =>
        isUsableModelsDevModel(model) && (!availableModelIds || availableModelIds.has(model.id))
    )
    .map(model => toRawModel(model));
}

const CatalogModelIdSchema = z.object({
  id: z.string(),
  canonical_model_id: z.string().optional().catch(undefined),
});

const CatalogMappingProviderSchema = z.object({
  models: z.record(z.string(), CatalogModelIdSchema),
});

// models.dev keys its `openrouter` provider by OpenRouter model ID, so its canonical IDs translate
// the models.dev vendor namespace (`zhipuai/glm-5.2`) into the catalog's (`z-ai/glm-5.2`).
export function indexCatalogModelIdsByCanonicalId(
  catalog: ModelsDevCatalog
): ReadonlyMap<string, string> {
  const index = new Map<string, string>();
  const entry = catalog[MODELS_DEV_OPENROUTER_ID];
  if (!entry) {
    console.warn('[sync-direct-byok-providers] models.dev catalog missing openrouter entry');
    return index;
  }
  for (const model of Object.values(CatalogMappingProviderSchema.parse(entry).models)) {
    const canonicalId = model.canonical_model_id;
    // Variants such as `:free` are routing options of a catalog model, not separate models.
    if (!canonicalId || model.id.includes(':')) continue;
    index.set(
      canonicalId,
      preferredCanonicalModelId(index.get(canonicalId), model.id, canonicalId)
    );
  }
  return index;
}

/** Maps each model of a models.dev provider entry to the Kilo catalog model id it serves, if any. */
export function mapModelsDevModelsToCatalogIds(
  provider: ModelsDevProvider,
  byCanonicalId: ReadonlyMap<string, string>
): Map<string, string> {
  const catalogModelIds = new Map<string, string>();
  for (const model of Object.values(provider.models)) {
    const catalogModelId = model.canonical_model_id && byCanonicalId.get(model.canonical_model_id);
    if (catalogModelId) catalogModelIds.set(model.id, catalogModelId);
  }
  return catalogModelIds;
}

async function getModelsDevMetadata(
  modelsDevId: string,
  ctx: SyncContext
): Promise<
  ReadonlyMap<string, Pick<DirectByokModel, 'catalog_model_id' | 'pricing' | 'reasoning_options'>>
> {
  const entry = (await ctx.getModelsDevCatalog())[modelsDevId];
  if (!entry) return new Map();
  const provider = ModelsDevProviderSchema.parse(entry);
  applyModelsDevPricing(provider, modelsDevId, await ctx.pricingCatalog);
  const ids = mapModelsDevModelsToCatalogIds(provider, await ctx.getCatalogModelIdsByCanonicalId());
  // Some providers list available models via their own API. Match their prices and reasoning
  // options by upstream id, even when the model has no corresponding OpenRouter catalog entry.
  return new Map(
    Object.values(provider.models).map(model => [
      model.id,
      {
        catalog_model_id: ids.get(model.id),
        pricing: model.cost,
        reasoning_options: supportedReasoningOptions(model.reasoning_options),
      },
    ])
  );
}

function getModelsDevEntry(modelsDevId: string, catalog: ModelsDevCatalog) {
  const entry = catalog[modelsDevId];
  if (!entry) {
    throw new Error(`models.dev catalog missing ${modelsDevId} entry`);
  }
  return entry;
}

function modelsDevFetcher(options: {
  providerId: DirectUserByokInferenceProviderId;
  modelsDevId: string;
  availableModelsUrl?: string;
}): ProviderFetcher {
  const metadataSource = options.availableModelsUrl
    ? openAICompatibleModelsSource(options.availableModelsUrl)
    : undefined;
  return {
    providerId: options.providerId,
    modelsDevId: options.modelsDevId,
    metadataSources: metadataSource
      ? [modelsDevCatalogSource, metadataSource]
      : [modelsDevCatalogSource],
    async fetch(ctx) {
      const entry = getModelsDevEntry(options.modelsDevId, await ctx.getModelsDevCatalog());
      if (!metadataSource) {
        return parseModelsDevProviderModels(entry);
      }
      const availableModels = await getMetadata(metadataSource, readDb);
      const availableModelIds = new Set(availableModels.data.map(model => model.id));
      return parseModelsDevProviderModels(entry, availableModelIds);
    },
  };
}

type DirectByokSyncMode = 'provider-list' | 'models-dev-filtered' | 'models-dev-only';

/**
 * Every registered direct-BYOK provider states how it is synced, or null when it serves a static
 * model list. The record is exhaustive so adding a provider requires choosing its sync mode.
 */
const PROVIDER_SYNC_MODES: Record<DirectUserByokInferenceProviderId, DirectByokSyncMode | null> = {
  'alibaba-token-plan': 'models-dev-only',
  'byteplus-coding': null,
  'chutes-byok': 'provider-list',
  edenai: 'models-dev-filtered',
  'inceptron-byok': 'provider-list',
  'kimi-coding': null,
  'morph-byok': 'provider-list',
  neuralwatt: 'provider-list',
  'nvidia-byok': 'models-dev-filtered',
  'ollama-cloud': 'models-dev-filtered',
  'opencode-go': 'models-dev-filtered',
  orcarouter: 'provider-list',
  synthetic: 'provider-list',
  'xiaomi-token-plan-ams': 'models-dev-only',
  'xiaomi-token-plan-sgp': 'models-dev-only',
  'zai-coding': 'models-dev-only',
};

/** The provider's model-list URL, derived from its canonical definition unless overridden. */
export function directByokProviderModelListUrl(provider: StaticDirectByokProvider): string {
  if (provider.modelListUrl) return provider.modelListUrl;
  if (!provider.apiUrl) throw new Error(`${provider.id} has no upstream API base URL`);
  return `${provider.apiUrl}/models`;
}

function buildProviderFetcher(provider: StaticDirectByokProvider): ProviderFetcher | null {
  const mode = PROVIDER_SYNC_MODES[provider.id];
  const modelsDevId = provider.models_dev_id;
  if (!modelsDevId) {
    if (mode !== null) {
      throw new Error(`${provider.id} has a sync mode but no models.dev ID`);
    }
    return null;
  }
  if (!mode) {
    throw new Error(`${provider.id} has a models.dev ID but no sync mode`);
  }
  switch (mode) {
    case 'provider-list':
      return openAICompatibleFetcher({
        providerId: provider.id,
        modelsDevId,
        url: directByokProviderModelListUrl(provider),
      });
    case 'models-dev-filtered':
      return modelsDevFetcher({
        providerId: provider.id,
        modelsDevId,
        availableModelsUrl: directByokProviderModelListUrl(provider),
      });
    case 'models-dev-only':
      return modelsDevFetcher({ providerId: provider.id, modelsDevId });
  }
}

const FETCHERS: ReadonlyArray<ProviderFetcher> = directByokProviderList.flatMap(provider => {
  const fetcher = buildProviderFetcher(provider);
  return fetcher ? [fetcher] : [];
});

export const directByokMetadataSources: ReadonlyArray<MetadataSource<unknown>> = [
  modelsDevPricingSource,
  ...new Map(
    FETCHERS.flatMap(fetcher => fetcher.metadataSources).map(source => [source.url, source])
  ).values(),
];

async function syncProvider(fetcher: ProviderFetcher, ctx: SyncContext): Promise<number> {
  const [fetched, metadata] = await Promise.all([
    fetcher.fetch(ctx),
    getModelsDevMetadata(fetcher.modelsDevId, ctx),
  ]);
  const models = fetched.map(raw => ({ ...normalizeRawModel(raw), ...metadata.get(raw.id) }));

  const synced_at = new Date().toISOString();
  await db
    .insert(direct_byok_model_lists)
    .values({ provider_id: fetcher.providerId, models, synced_at })
    .onConflictDoUpdate({
      target: direct_byok_model_lists.provider_id,
      set: { models, synced_at },
    });

  return models.length;
}

export async function syncDirectByokModels(): Promise<
  Partial<Record<DirectUserByokInferenceProviderId, number>>
> {
  let catalogPromise: Promise<ModelsDevCatalog> | null = null;
  let catalogModelIdsPromise: Promise<ReadonlyMap<string, string>> | null = null;
  const getModelsDevCatalog = () => (catalogPromise ??= loadModelsDevCatalog());
  const ctx: SyncContext = {
    getModelsDevCatalog,
    pricingCatalog: loadModelsDevPricingCatalog(),
    getCatalogModelIdsByCanonicalId() {
      catalogModelIdsPromise ??= getModelsDevCatalog().then(indexCatalogModelIdsByCanonicalId);
      return catalogModelIdsPromise;
    },
  };
  const entries = await Promise.all(
    FETCHERS.map(async fetcher => [fetcher.providerId, await syncProvider(fetcher, ctx)] as const)
  );
  return Object.fromEntries(entries);
}

async function removeUnsupportedByokKeysSafely(): Promise<number> {
  try {
    const providerIds = await removeUnsupportedByokKeys();
    if (providerIds.length > 0) {
      console.log(
        `[sync-direct-byok-providers] removed ${providerIds.length} BYOK keys of unsupported providers:`,
        [...new Set(providerIds)]
      );
    }
    return providerIds.length;
  } catch (err) {
    console.error('[sync-direct-byok-providers] removing unsupported BYOK keys failed', err);
    captureException(err, { tags: { component: 'sync-direct-byok-unsupported-keys' } });
    return 0;
  }
}

export async function syncAndStoreDirectByokProviders() {
  const startTime = performance.now();
  const direct_byok_model_counts = await syncDirectByokModels();
  console.log('[sync-direct-byok-providers] model counts:', direct_byok_model_counts);
  const removed_unsupported_byok_keys = await removeUnsupportedByokKeysSafely();
  const completed_at = await recordSyncCompleted('direct_byok');
  const counts = Object.values(direct_byok_model_counts);
  return {
    completed_at,
    total_providers: counts.length,
    total_models: counts.reduce((sum, count) => sum + count, 0),
    direct_byok_model_counts,
    removed_unsupported_byok_keys,
    time: performance.now() - startTime,
  };
}
