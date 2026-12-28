import type { OpenRouterPricing } from '@kilocode/db/schema-types';
import {
  getModelDisplayPricing,
  getUndiscountedDisplayRates,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/display-pricing';
import type { OfferingPricing } from '@/components/organizations/providers-and-models/providersAndModels.types';
import { formatModelPrices } from '@/components/models/util';

/**
 * Prices for one provider endpoint: its default list price, with OpenRouter
 * discounts undone. Custom pricing never applies to a single provider's price.
 */
export function getOfferingPricing(
  endpointPricing: OpenRouterPricing,
  outputModalities: readonly string[]
): OfferingPricing {
  const listPricing = getModelDisplayPricing(endpointPricing) ?? endpointPricing;
  return formatModelPrices(
    { ...listPricing, display_pricing: getUndiscountedDisplayRates(endpointPricing) },
    outputModalities,
    '/1M'
  );
}
