import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { readCachedWithSource } from '@kilocode/web-shared/lib/cached-fetch';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  getVercelModelIdOverrides,
  type VercelModelIdOverrides,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import {
  findVercelOnlyModels,
  findVercelOnlyNonChatModels,
  type VercelOnlyModel,
  type VercelOnlyNonChatModel,
  type VercelOnlyNonChatModelType,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/find-vercel-only-models';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { vercelCatalogPricing } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/display-pricing';

/** As OpenRouter prices its routers: the price depends on the model the router picks. */
const ROUTER_PRICING = { prompt: '-1', completion: '-1' };

export function toVercelOnlyCatalogModel(model: VercelOnlyModel): OpenRouterCatalogModel {
  const { id, name, storedModel, contextWindow, modalities, pricing } = model;
  // Without `opencode`, the catalog derives it with getGatewayOpenCodeSettings, which routing also
  // uses to resolve variants.
  return {
    id,
    name,
    created: storedModel.released ?? storedModel.created ?? 0,
    description: storedModel.description ?? '',
    architecture: {
      input_modalities: modalities.input,
      output_modalities: modalities.output,
      tokenizer: 'Other',
    },
    top_provider: {
      is_moderated: false,
      context_length: contextWindow,
      max_completion_tokens: storedModel.max_tokens,
    },
    pricing: pricing ? vercelCatalogPricing(pricing) : ROUTER_PRICING,
    context_length: contextWindow,
    supported_parameters: storedModel.supported_parameters,
    expiration_date: storedModel.deprecated_at
      ? new Date(storedModel.deprecated_at).toISOString().slice(0, 10)
      : undefined,
  };
}

/**
 * Catalog entries for the chat models only Vercel AI Gateway serves, newest first.
 */
export async function getVercelOnlyCatalogModels({
  openRouterModels,
  listedOpenRouterModels = openRouterModels,
  openRouterMetadata,
}: {
  openRouterModels: readonly OpenRouterCatalogModel[];
  /** The models of `openRouterModels` the catalog lists; a Vercel-only model may not reuse their names. */
  listedOpenRouterModels?: readonly OpenRouterCatalogModel[];
  openRouterMetadata: GatewayModelMap;
}): Promise<OpenRouterCatalogModel[]> {
  const [vercelMetadata, overrides] = await Promise.all([
    getVercelModelsMetadataFromDatabase(),
    getVercelModelIdOverrides(),
  ]);

  return findVercelOnlyModels({
    openRouterModelIds: [
      ...openRouterModels.map(model => model.id),
      ...Object.keys(openRouterMetadata),
    ],
    openRouterModels,
    listedOpenRouterModels,
    vercelMetadata,
    overrides,
  })
    .map(model => toVercelOnlyCatalogModel(model))
    .sort((a, b) => b.created - a.created);
}

type NonChatModelsById = ReadonlyMap<string, VercelOnlyNonChatModel>;

const NO_NON_CHAT_MODELS: NonChatModelsById = new Map();

// Catalogs and overrides refresh independently, so an entry holds only while all three match.
const nonChatModelsBySnapshot = new WeakMap<
  GatewayModelMap,
  {
    vercelMetadata: GatewayModelMap;
    overrides: VercelModelIdOverrides;
    byType: Map<VercelOnlyNonChatModelType, NonChatModelsById>;
  }
>();

/**
 * The embedding or System One models only Vercel AI Gateway serves, by the ID Kilo lists and
 * routes them under. Empty while a catalog or the ID overrides are unavailable, because a model
 * OpenRouter serves would then look Vercel-only.
 */
export async function getVercelOnlyNonChatModels(
  type: VercelOnlyNonChatModelType
): Promise<NonChatModelsById> {
  const [openRouter, vercel, overrides] = await Promise.all([
    readCachedWithSource(getOpenRouterModelsMetadataFromDatabase),
    readCachedWithSource(getVercelModelsMetadataFromDatabase),
    readCachedWithSource(getVercelModelIdOverrides),
  ]);
  const openRouterModelIds = Object.keys(openRouter.value);
  if (openRouterModelIds.length === 0 || overrides.coldDefault) return NO_NON_CHAT_MODELS;

  let snapshot = nonChatModelsBySnapshot.get(openRouter.value);
  if (snapshot?.vercelMetadata !== vercel.value || snapshot.overrides !== overrides.value) {
    snapshot = { vercelMetadata: vercel.value, overrides: overrides.value, byType: new Map() };
    nonChatModelsBySnapshot.set(openRouter.value, snapshot);
  }
  let models = snapshot.byType.get(type);
  if (!models) {
    models = new Map(
      findVercelOnlyNonChatModels(type, {
        openRouterModelIds,
        openRouterModels: Object.values(openRouter.value),
        vercelMetadata: vercel.value,
        overrides: overrides.value,
      }).map(model => [model.id, model])
    );
    snapshot.byType.set(type, models);
  }
  return models;
}
