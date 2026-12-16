import * as z from 'zod';
import type { DirectByokModel } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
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
  shortenDisplayName,
  toRawModel,
  type ModelsDevCatalog,
  type ModelsDevProvider,
  type RawModel,
} from './models-dev';
import { recordSyncCompleted } from '@/lib/providers/sync-state';
import { captureException } from '@sentry/nextjs';
import { removeUnsupportedByokKeys } from './remove-unsupported-byok-keys';

// Synthetic's own catalog lists USD per token and can be more current than models.dev.
const syntheticRate = z
  .string()
  .regex(/^\$?\d+(?:\.\d+)?$/)
  .transform(value => Number(value.replace(/^\$/, '')) * 1_000_000)
  .pipe(z.number());
const syntheticPricing = z.object({
  prompt: syntheticRate,
  completion: syntheticRate,
  input_cache_reads: syntheticRate.optional(),
  input_cache_writes: syntheticRate.optional(),
});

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
      pricing: syntheticPricing.optional().catch(undefined),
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
  metadataSources: ReadonlyArray<MetadataSource<unknown>>;
  fetch(ctx: SyncContext): Promise<RawModel[]>;
};

function openAICompatibleFetcher(options: {
  providerId: DirectUserByokInferenceProviderId;
  url: string;
}): ProviderFetcher {
  const metadataSource = openAICompatibleModelsSource(options.url);
  return {
    providerId: options.providerId,
    metadataSources: [metadataSource],
    async fetch() {
      return toOpenAICompatibleRawModels(
        await getMetadata(metadataSource, readDb),
        options.providerId
      );
    },
  };
}

export function parseOpenAICompatibleProviderModels(entry: unknown): RawModel[] {
  return toOpenAICompatibleRawModels(OpenAICompatibleModelsResponseSchema.parse(entry));
}

function toOpenAICompatibleRawModels(
  parsed: OpenAICompatibleModelsResponse,
  providerId?: DirectUserByokInferenceProviderId
): RawModel[] {
  return parsed.data
    .filter(model => !model.supported_features || model.supported_features.includes('tools'))
    .map((model): RawModel => ({
      id: model.id,
      ...(providerId === 'synthetic' &&
        model.pricing && {
          pricing: [
            {
              start_context_length: 0,
              pricing: {
                prompt_per_million: model.pricing.prompt,
                completion_per_million: model.pricing.completion,
                input_cache_read_per_million: model.pricing.input_cache_reads ?? null,
                input_cache_write_per_million: model.pricing.input_cache_writes ?? null,
              },
            },
          ],
        }),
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

function getModelsDevId(providerId: DirectUserByokInferenceProviderId): string | undefined {
  return directByokProviderList.find(provider => provider.id === providerId)?.models_dev_id;
}

function isPreferredCatalogModelId(candidate: string, current: string, canonicalId: string) {
  if (current === canonicalId) return false;
  return candidate === canonicalId || candidate.length < current.length;
}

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
  for (const model of Object.values(ModelsDevProviderSchema.parse(entry).models)) {
    const canonicalId = model.canonical_model_id;
    // Variants such as `:free` are routing options of a catalog model, not separate models.
    if (!canonicalId || model.id.includes(':')) continue;
    const current = index.get(canonicalId);
    if (!current || isPreferredCatalogModelId(model.id, current, canonicalId)) {
      index.set(canonicalId, model.id);
    }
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
  providerId: DirectUserByokInferenceProviderId,
  ctx: SyncContext
): Promise<ReadonlyMap<string, Pick<DirectByokModel, 'catalog_model_id' | 'pricing'>>> {
  const modelsDevId = getModelsDevId(providerId);
  if (!modelsDevId) return new Map();
  const entry = (await ctx.getModelsDevCatalog())[modelsDevId];
  if (!entry) return new Map();
  const provider = ModelsDevProviderSchema.parse(entry);
  applyModelsDevPricing(provider, modelsDevId, await ctx.pricingCatalog);
  const ids = mapModelsDevModelsToCatalogIds(provider, await ctx.getCatalogModelIdsByCanonicalId());
  // Some providers list available models via their own API. Match their prices by upstream id,
  // even when the model has no corresponding OpenRouter catalog entry.
  return new Map(
    Object.values(provider.models).map(model => [
      model.id,
      { catalog_model_id: ids.get(model.id), ...(model.cost && { pricing: model.cost }) },
    ])
  );
}

function getModelsDevEntry(
  providerId: DirectUserByokInferenceProviderId,
  catalog: ModelsDevCatalog
) {
  const catalogKey = getModelsDevId(providerId);
  if (!catalogKey) {
    throw new Error(`${providerId} has no models.dev ID`);
  }
  const entry = catalog[catalogKey];
  if (!entry) {
    throw new Error(`models.dev catalog missing ${catalogKey} entry`);
  }
  return entry;
}

function modelsDevFetcher(
  providerId: DirectUserByokInferenceProviderId,
  availableModelsUrl?: string
): ProviderFetcher {
  const metadataSource = availableModelsUrl
    ? openAICompatibleModelsSource(availableModelsUrl)
    : undefined;
  return {
    providerId,
    metadataSources: metadataSource
      ? [modelsDevCatalogSource, metadataSource]
      : [modelsDevCatalogSource],
    async fetch(ctx) {
      const entry = getModelsDevEntry(providerId, await ctx.getModelsDevCatalog());
      if (!metadataSource) {
        return parseModelsDevProviderModels(entry);
      }
      const availableModels = await getMetadata(metadataSource, readDb);
      const availableModelIds = new Set(availableModels.data.map(model => model.id));
      return parseModelsDevProviderModels(entry, availableModelIds);
    },
  };
}

const FETCHERS: ReadonlyArray<ProviderFetcher> = [
  openAICompatibleFetcher({
    providerId: 'neuralwatt',
    url: 'https://api.neuralwatt.com/v1/models',
  }),
  modelsDevFetcher('nvidia-byok', 'https://integrate.api.nvidia.com/v1/models'),
  openAICompatibleFetcher({
    providerId: 'chutes-byok',
    url: 'https://llm.chutes.ai/v1/models',
  }),
  openAICompatibleFetcher({
    providerId: 'orcarouter',
    url: 'https://api.orcarouter.ai/v1/models',
  }),
  openAICompatibleFetcher({
    providerId: 'inceptron-byok',
    url: 'https://api.inceptron.io/v1/models',
  }),
  openAICompatibleFetcher({
    providerId: 'synthetic',
    url: 'https://api.synthetic.new/v1/models',
  }),
  openAICompatibleFetcher({
    providerId: 'morph-byok',
    url: 'https://www.morphllm.com/api/models/json',
  }),
  modelsDevFetcher('alibaba-token-plan'),
  modelsDevFetcher('edenai', 'https://api.edenai.run/v3/models'),
  modelsDevFetcher('zai-coding'),
  modelsDevFetcher('ollama-cloud', 'https://ollama.com/v1/models'),
  modelsDevFetcher('opencode-go', 'https://opencode.ai/zen/go/v1/models'),
  modelsDevFetcher('xiaomi-token-plan-ams'),
  modelsDevFetcher('xiaomi-token-plan-sgp'),
];

export const directByokMetadataSources: ReadonlyArray<MetadataSource<unknown>> = [
  modelsDevPricingSource,
  ...new Map(
    FETCHERS.flatMap(fetcher => fetcher.metadataSources).map(source => [source.url, source])
  ).values(),
];

async function syncProvider(fetcher: ProviderFetcher, ctx: SyncContext): Promise<number> {
  const [fetched, metadata] = await Promise.all([
    fetcher.fetch(ctx),
    getModelsDevMetadata(fetcher.providerId, ctx),
  ]);
  const models: DirectByokModel[] = [];

  for (const raw of fetched) {
    const catalog = metadata.get(raw.id);
    models.push({
      ...normalizeRawModel(raw),
      catalog_model_id: catalog?.catalog_model_id,
      pricing:
        fetcher.providerId === 'synthetic' && raw.pricing
          ? raw.pricing
          : (catalog?.pricing ?? raw.pricing),
    });
  }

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
