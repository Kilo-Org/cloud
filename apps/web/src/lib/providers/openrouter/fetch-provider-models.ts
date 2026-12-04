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
import * as z from 'zod';

const ProviderModelSlugs = z.object({
  data: z.object({ models: z.array(z.looseObject({ slug: z.string() })) }),
});

/**
 * Drops `~vendor/family-latest` aliases before the strict parse. OpenRouter lists them under
 * every provider with a null `updated_at`, sometimes a null endpoint price, and an endpoint of an
 * unrelated provider. Kilo resolves aliases itself (`injectVirtualModels`), so the listed entries
 * would only fail the parse or add bogus rows.
 */
function withoutLatestAliases(raw: unknown): unknown {
  const { data } = ProviderModelSlugs.parse(raw);
  return { data: { models: data.models.filter(model => !isLatestAliasId(model.slug)) } };
}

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
    parse: raw =>
      OpenRouterSearchResponse.parse(withoutLatestAliases(raw)).data.models.filter(
        model => model.endpoint?.variant !== 'batch'
      ),
  };
}

export function fetchModelsForProvider(provider: OpenRouterProvider): Promise<OpenRouterModel[]> {
  return getMetadata(openRouterProviderModelsSource(provider.name), readDb);
}
