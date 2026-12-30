import {
  OrganizationDataRegionSchema,
  type OpenRouterEndpoint,
  type OpenRouterPricing,
} from '@kilocode/db/schema-types';
import {
  getModelDisplayPricing,
  getUndiscountedDisplayRates,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/display-pricing';
import type {
  OfferingPricing,
  OfferingRegionalPrices,
} from '@/components/organizations/providers-and-models/providersAndModels.types';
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

export function getOfferingRegionalPrices(
  { vercel_regional_pricing }: Pick<OpenRouterEndpoint, 'vercel_regional_pricing'>,
  outputModalities: readonly string[]
): OfferingRegionalPrices {
  const prices: OfferingRegionalPrices = {};
  for (const region of OrganizationDataRegionSchema.options) {
    const pricing = vercel_regional_pricing?.[region];
    if (!pricing) continue;
    prices[region] = {
      ...formatModelPrices(pricing, outputModalities, '/1M'),
      surchargePercent: pricing.surcharge_percent,
    };
  }
  return prices;
}
