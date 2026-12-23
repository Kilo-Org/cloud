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

type PricedEndpoint = {
  pricing: OpenRouterPricing;
  outputModalities: readonly string[];
};

const isTokenPrice = (price: string) => price === 'Free' || price.endsWith('/1M');

/** The price of the endpoint with the lowest input price, then the lowest output price. */
export function getLowestOfferingPricing(
  endpoints: readonly PricedEndpoint[]
): OfferingPricing | undefined {
  const offerings = endpoints.map(({ pricing, outputModalities }) => {
    const { prompt, completion } = getModelDisplayPricing(pricing) ?? pricing;
    return {
      price: getOfferingPricing(pricing, outputModalities),
      prompt: Number(prompt),
      completion: Number(completion),
    };
  });
  const [first] = offerings;
  if (!first) return undefined;

  // Prices per image, second or request cannot be ranked against token prices. The prices shown
  // for image-only models can come from `display_pricing` instead of `prompt` and `completion`.
  const comparable =
    endpoints.every(
      ({ outputModalities }) =>
        !outputModalities.includes('image') || outputModalities.includes('text')
    ) &&
    offerings.every(
      ({ price }) => isTokenPrice(price.promptPrice) && isTokenPrice(price.completionPrice)
    );
  if (!comparable) {
    const same = offerings.every(
      ({ price }) =>
        price.promptPrice === first.price.promptPrice &&
        price.completionPrice === first.price.completionPrice
    );
    return same ? first.price : { promptPrice: 'Varies', completionPrice: 'Varies' };
  }
  return offerings.reduce((lowest, offering) =>
    offering.prompt < lowest.prompt ||
    (offering.prompt === lowest.prompt && offering.completion < lowest.completion)
      ? offering
      : lowest
  ).price;
}
