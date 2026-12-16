import type { CustomPricingConfig, ModelPricing } from '@kilocode/db/schema-types';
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
  pricingTiers: ModelPricing
): OpenRouterCatalogModel['pricing'] {
  const rates = pricingTiers[0];
  return {
    ...pricing,
    prompt: formatPricePerToken(rates.input),
    completion: formatPricePerToken(rates.output),
    ...(rates.reasoning !== undefined && {
      internal_reasoning: formatPricePerToken(rates.reasoning),
    }),
    input_cache_read:
      rates.cache_read === undefined ? undefined : formatPricePerToken(rates.cache_read),
    input_cache_write:
      rates.cache_write === undefined ? undefined : formatPricePerToken(rates.cache_write),
  };
}
