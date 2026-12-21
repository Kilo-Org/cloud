import {
  OpenRouterSearchResponse,
  type OpenRouterModel,
  type OpenRouterProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import { ATTRIBUTION_HEADERS } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/attribution-headers';
import {
  getMetadata,
  type MetadataSource,
} from '@kilocode/web-shared/lib/ai-gateway/metadata-cache';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { readDb } from '@kilocode/web-shared/lib/drizzle';

// OpenRouter also lists models that require APIs Kilo doesn't serve. Chat models
// can have additional outputs alongside text. System One uses `decisions`.
const supportedOutputModalities = new Set(['text', 'embeddings', 'transcription', 'decisions']);

export function openRouterProviderModelsSource(
  providerName: string
): MetadataSource<OpenRouterModel[]> {
  const searchParams = new URLSearchParams({
    providers: providerName,
    fmt: 'cards',
  });
  return {
    url: `https://openrouter.ai/api/frontend/v1/models/find?${searchParams}`,
    headers: () => ATTRIBUTION_HEADERS,
    // Kilo resolves `~` latest aliases itself (`injectVirtualModels`), and the ones OpenRouter lists
    // under a provider carry another provider's endpoint, so they must not become snapshot rows.
    parse: raw =>
      OpenRouterSearchResponse.parse(raw).data.models.filter(
        model =>
          model.endpoint?.variant !== 'batch' &&
          !isLatestAliasId(model.slug) &&
          model.output_modalities.some(output => supportedOutputModalities.has(output))
      ),
  };
}

export function fetchModelsForProvider(provider: OpenRouterProvider): Promise<OpenRouterModel[]> {
  return getMetadata(openRouterProviderModelsSource(provider.name), readDb);
}
