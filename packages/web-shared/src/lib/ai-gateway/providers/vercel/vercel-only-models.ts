import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { getVercelModelsMetadataFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { getVercelModelIdOverrides } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import {
  findVercelOnlyModels,
  type VercelOnlyModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/find-vercel-only-models';
import { getRuntimeGatewayRoutingConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-config';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';

function toVercelOnlyCatalogModel(model: VercelOnlyModel): OpenRouterCatalogModel {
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
    pricing: {
      prompt: pricing.input,
      completion: pricing.output,
      ...(pricing.input_cache_read && { input_cache_read: pricing.input_cache_read }),
      ...(pricing.input_cache_write && { input_cache_write: pricing.input_cache_write }),
    },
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
  const [routingConfig, vercelMetadata, overrides] = await Promise.all([
    getRuntimeGatewayRoutingConfig(),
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
    .filter(model => !routingConfig.vercelOptOutModels.has(model.id))
    .map(model => toVercelOnlyCatalogModel(model))
    .sort((a, b) => b.created - a.created);
}
