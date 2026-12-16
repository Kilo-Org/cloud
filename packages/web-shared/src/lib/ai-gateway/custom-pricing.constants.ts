import type { CustomPricingConfig, CustomPricingTiers } from '@kilocode/db/schema-types';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';

// Keep this file free of server-only dependencies: the admin Gateway page imports it.

export const EMPTY_CUSTOM_PRICING_CONFIG: CustomPricingConfig = {
  free_models: [],
  expensive_models: [],
};

export function formatPricePerToken(pricePerMillion: number): string {
  return (pricePerMillion / 1_000_000).toFixed(12);
}

/** Model lists show the base rates for a short request. */
export function applyPricingTiers(
  pricing: OpenRouterCatalogModel['pricing'],
  pricingTiers: CustomPricingTiers
): OpenRouterCatalogModel['pricing'] {
  const rates = pricingTiers[0].pricing;
  return {
    ...pricing,
    prompt: formatPricePerToken(rates.prompt_per_million),
    completion: formatPricePerToken(rates.completion_per_million),
    ...(rates.reasoning_per_million !== undefined && {
      internal_reasoning: formatPricePerToken(rates.reasoning_per_million),
    }),
    input_cache_read:
      rates.input_cache_read_per_million === null
        ? undefined
        : formatPricePerToken(rates.input_cache_read_per_million),
    input_cache_write:
      rates.input_cache_write_per_million === null
        ? undefined
        : formatPricePerToken(rates.input_cache_write_per_million),
  };
}
