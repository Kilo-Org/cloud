import * as z from 'zod';
import {
  getKiloEmbeddingModel,
  KILO_DEFAULT_EMBEDDING_MODEL,
  KILO_EMBEDDING_MODEL_ALIASES,
  type DiscoveredKiloEmbeddingModel,
  type KiloEmbeddingModelCatalog,
} from '@kilocode/web-shared/lib/ai-gateway/embeddings/kilo-embedding-models';
import {
  assertMinimumCount,
  getMetadata,
  type MetadataSource,
} from '@kilocode/web-shared/lib/ai-gateway/metadata-cache';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getVercelOnlyNonChatModels } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/vercel-only-models';

const OpenRouterEmbeddingModelsSchema = z.object({
  data: z.array(z.object({ id: z.string().min(1), name: z.string().min(1) })),
  total_count: z.number().int().nonnegative().optional(),
  links: z.object({ next: z.string().nullable().optional() }).optional(),
});

type OpenRouterEmbeddingModels = Pick<z.infer<typeof OpenRouterEmbeddingModelsSchema>, 'data'>;

const EMBEDDING_MODELS_URL = 'https://openrouter.ai/api/v1/embeddings/models';

export const openRouterEmbeddingModelsMetadataSource: MetadataSource<OpenRouterEmbeddingModels> = {
  // Omitting both pagination parameters requests the full inventory, not the default page size.
  url: EMBEDDING_MODELS_URL,
  timeoutMs: 15_000,
  parse: raw => {
    const parsed = OpenRouterEmbeddingModelsSchema.parse(raw);
    assertMinimumCount(EMBEDDING_MODELS_URL, parsed.data.length, 1);
    if (
      parsed.links?.next != null ||
      (parsed.total_count !== undefined && parsed.total_count !== parsed.data.length)
    ) {
      throw new Error('OpenRouter embedding model inventory is truncated');
    }
    if (new Set(parsed.data.map(model => model.id)).size !== parsed.data.length) {
      throw new Error('OpenRouter embedding model inventory contains duplicate IDs');
    }
    return { data: parsed.data };
  },
};

function toCatalogModel({ id, name }: { id: string; name: string }): DiscoveredKiloEmbeddingModel {
  // These are Kilo's local metadata/defaults, never inferred from upstream descriptions or
  // supported_parameters (which do not reliably describe embedding dimension support).
  return { scoreThreshold: 0.35, ...getKiloEmbeddingModel(id), id, name };
}

function buildCatalog(stored: OpenRouterEmbeddingModels): KiloEmbeddingModelCatalog {
  const models = stored.data.map(toCatalogModel);
  const modelIds = new Set(models.map(model => model.id));
  const defaultModel = modelIds.has(KILO_DEFAULT_EMBEDDING_MODEL)
    ? KILO_DEFAULT_EMBEDDING_MODEL
    : models[0]?.id;
  if (!defaultModel) throw new Error('OpenRouter embedding model inventory is empty');

  return {
    defaultModel,
    models,
    aliases: Object.fromEntries(
      Object.entries(KILO_EMBEDDING_MODEL_ALIASES).filter(([, id]) => modelIds.has(id))
    ),
  };
}

function createCatalogReader() {
  return createCachedFetch<KiloEmbeddingModelCatalog | null>(
    async () => {
      // Any valid stored snapshot wins, regardless of age. Missing or unusable rows fall back
      // upstream without writing metadata; both sources share this cache's LKG and backoff.
      const metadata = await getMetadata(openRouterEmbeddingModelsMetadataSource, readDb);
      return buildCatalog(metadata);
    },
    300_000,
    null,
    { name: 'openRouterEmbeddingModelCatalog' }
  );
}

let catalogReader = createCatalogReader();

/** Only the models OpenRouter serves. */
export async function getOpenRouterEmbeddingModelCatalogFromDatabase(): Promise<KiloEmbeddingModelCatalog | null> {
  return catalogReader();
}

type VercelOnlyModels = Awaited<ReturnType<typeof getVercelOnlyNonChatModels>>;

const mergedCatalogs = new WeakMap<
  KiloEmbeddingModelCatalog,
  { vercelOnly: VercelOnlyModels; merged: KiloEmbeddingModelCatalog }
>();

/** The models OpenRouter serves, followed by those only Vercel AI Gateway serves. */
export async function getKiloEmbeddingModelCatalogFromDatabase(): Promise<KiloEmbeddingModelCatalog | null> {
  const [catalog, vercelOnly] = await Promise.all([
    getOpenRouterEmbeddingModelCatalogFromDatabase(),
    getVercelOnlyNonChatModels('embedding'),
  ]);
  if (!catalog || vercelOnly.size === 0) return catalog;
  const cached = mergedCatalogs.get(catalog);
  if (cached?.vercelOnly === vercelOnly) return cached.merged;

  // The two OpenRouter inventories refresh independently, so one can already list a model.
  const listedIds = new Set(catalog.models.map(model => model.id));
  const added = [...vercelOnly.values()].filter(model => !listedIds.has(model.id));
  const merged = { ...catalog, models: [...catalog.models, ...added.map(toCatalogModel)] };
  mergedCatalogs.set(catalog, { vercelOnly, merged });
  return merged;
}

export function resetKiloEmbeddingModelCatalogCache() {
  catalogReader = createCatalogReader();
}
