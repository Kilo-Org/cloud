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

/**
 * Prices per region. The surcharge compares them with the global price `getOfferingPricing` shows,
 * which can be OpenRouter's and higher than Vercel's.
 */
export function getOfferingRegionalPrices(
  {
    pricing: endpointPricing,
    vercel_regional_pricing,
  }: Pick<OpenRouterEndpoint, 'pricing' | 'vercel_regional_pricing'>,
  outputModalities: readonly string[]
): OfferingRegionalPrices {
  const globalPricing = getModelDisplayPricing(endpointPricing) ?? endpointPricing;
  const prices: OfferingRegionalPrices = {};
  for (const region of OrganizationDataRegionSchema.options) {
    const pricing = vercel_regional_pricing?.[region];
    if (!pricing) continue;
    const surcharges = (['prompt', 'completion'] as const).map(key => {
      const globalPrice = Number(globalPricing[key]);
      return globalPrice > 0 ? Number(pricing[key]) / globalPrice - 1 : 0;
    });
    prices[region] = {
      ...formatModelPrices(pricing, outputModalities, '/1M'),
      surchargePercent: Math.round(Math.max(...surcharges) * 100),
    };
  }
  return prices;
}
