import type { Endpoint, GatewayModel, OpenRouterPricing } from '@kilocode/db/schema-types';

export type EndpointPricing = NonNullable<Endpoint['pricing']>;

export function vercelCatalogPricing(
  pricing: NonNullable<GatewayModel['pricing']>
): EndpointPricing {
  return {
    prompt: pricing.input,
    completion: pricing.output,
    ...(pricing.input_cache_read && { input_cache_read: pricing.input_cache_read }),
    ...(pricing.input_cache_write && { input_cache_write: pricing.input_cache_write }),
  };
}

const PRICE_KEYS = [
  'prompt',
  'completion',
  'image',
  'request',
  'input_cache_read',
  'input_cache_write',
  'web_search',
  'internal_reasoning',
] as const satisfies readonly (keyof EndpointPricing)[];

type PriceKey = (typeof PRICE_KEYS)[number];

/** The token prices Vercel multiplies during its peak windows. */
const PEAK_MULTIPLIED_KEYS = [
  'prompt',
  'completion',
  'input_cache_read',
  'input_cache_write',
  'internal_reasoning',
] as const satisfies readonly PriceKey[];

export function undoPricingDiscount(pricing: EndpointPricing): EndpointPricing {
  const { discount, ...prices } = pricing;
  if (discount === undefined || discount <= 0) return pricing;
  const factor = 1 - discount;
  if (factor <= 0) return prices;
  const result = { ...prices };
  if (prices.video_duration_pricing) {
    result.video_duration_pricing = prices.video_duration_pricing.map(tier => ({
      cost_per_second: (Number(tier.cost_per_second) / factor).toFixed(12),
    }));
  }
  for (const key of PRICE_KEYS) {
    const value = prices[key];
    if (value !== undefined) {
      result[key] = (Number.parseFloat(value) / factor).toFixed(12);
    }
  }
  return result;
}

/** Video rates are separate from both token prices, which are usually zero. */
export function videoDisplayPricing(
  pricing: OpenRouterPricing
): OpenRouterPricing['display_pricing'] {
  const discount = pricing.discount ?? 0;
  if (discount <= 0 || discount >= 1) return pricing.display_pricing;
  const listPrice = (price: string) => (Number(price) / (1 - discount)).toFixed(12);
  return pricing.display_pricing?.map(rate => {
    if (rate.kind !== 'unit') return rate;
    return {
      ...rate,
      price: rate.price && listPrice(rate.price),
      tiers: rate.tiers?.map(tier => ({ price: listPrice(tier.price) })),
    };
  });
}

/** Whether an `overrides` entry is a long-context surcharge rather than a time-of-day window. */
function isLongContextOverride(override: NonNullable<EndpointPricing['overrides']>[number]) {
  return override.min_prompt_tokens !== undefined && override.min_prompt_tokens > 0;
}

/**
 * The highest price at any time of day for a short prompt, without the time-of-day fields: the
 * higher of the base price and each OpenRouter time-of-day `overrides` window, times Vercel's peak
 * multiplier. Long-context overrides are ignored.
 */
export function getPeakPricing(pricing: EndpointPricing): EndpointPricing {
  return peakPricing(pricing, false);
}

/**
 * The highest price at any time of day, including long-context prices: like
 * {@link getPeakPricing}, but also the higher of each OpenRouter long-context override and each
 * Vercel `*_tiers` price. Spending safeguards must use this price. Vercel's tier costs are compared
 * as stored, so a discount, which applies to the base price, is undone on them too, which can only
 * raise the result.
 */
export function getWorstCasePeakPricing(pricing: EndpointPricing): EndpointPricing {
  return peakPricing(pricing, true);
}

/** Vercel's context-length price tiers, by the base price field each one tiers. */
const TIER_FIELDS = [
  ['prompt_tiers', 'prompt'],
  ['completion_tiers', 'completion'],
  ['input_cache_read_tiers', 'input_cache_read'],
  ['input_cache_write_tiers', 'input_cache_write'],
] as const satisfies readonly (readonly [keyof EndpointPricing, PriceKey])[];

function peakPricing(pricing: EndpointPricing, includeLongContext: boolean): EndpointPricing {
  const { overrides, peak_pricing, ...prices } = pricing;
  if (
    overrides === undefined &&
    peak_pricing === undefined &&
    TIER_FIELDS.every(([tiersKey]) => pricing[tiersKey] === undefined)
  )
    return pricing;
  for (const [tiersKey] of TIER_FIELDS) delete prices[tiersKey];
  let result: EndpointPricing = prices;
  for (const override of overrides ?? []) {
    if (!includeLongContext && isLongContextOverride(override)) continue;
    const { prompt, completion, input_cache_read, input_cache_write } = override;
    result = maxEndpointPricing(result, {
      prompt,
      completion,
      input_cache_read,
      input_cache_write,
    });
  }
  if (includeLongContext) {
    for (const [tiersKey, priceKey] of TIER_FIELDS) {
      for (const { cost } of pricing[tiersKey] ?? []) {
        result = maxEndpointPricing(result, { [priceKey]: cost });
      }
    }
  }
  const multiplier = peak_pricing?.multiplier ?? 1;
  if (multiplier > 1) {
    result = { ...result };
    for (const key of PEAK_MULTIPLIED_KEYS) {
      const price = Number.parseFloat(result[key] ?? '');
      if (Number.isFinite(price)) result[key] = (price * multiplier).toFixed(12);
    }
  }
  return result;
}

/**
 * The price Kilo shows for one provider endpoint: its short-context peak price, without a discount.
 *
 * This is intentional: the short-context peak price is the most likely price a user pays. A
 * surcharge is still possible for a long context, or when a request falls back to another
 * provider. Use {@link getWorstCaseModelPricing} where the price bounds spending.
 */
export function getModelDisplayPricing(
  pricing: EndpointPricing | undefined
): EndpointPricing | undefined {
  if (!pricing) return undefined;
  return undoPricingDiscount(getPeakPricing(pricing));
}

/** The highest price an endpoint can charge, long-context prices included, without a discount. */
export function getWorstCaseModelPricing(
  pricing: EndpointPricing | undefined
): EndpointPricing | undefined {
  if (!pricing) return undefined;
  return undoPricingDiscount(getWorstCasePeakPricing(pricing));
}

/**
 * The higher of each price, so a provider price never shows lower than either gateway charges.
 * Both prices must already be display prices, without a discount.
 */
export function maxEndpointPricing(
  a: EndpointPricing,
  b: Partial<Record<PriceKey, string>>
): EndpointPricing {
  const result: EndpointPricing = { ...a };
  for (const key of PRICE_KEYS) {
    const price = b[key];
    if (price === undefined) continue;
    const current = result[key];
    // A missing price counts as free, so the other side's zero prices are not copied in.
    if (Number.parseFloat(price) > (current === undefined ? 0 : Number.parseFloat(current))) {
      result[key] = price;
    }
  }
  return result;
}

/** Which price of an endpoint to show: the likely short-context one, or the highest it can charge. */
export type PricingMode = 'shortContext' | 'worstCase';

export function getEndpointPricing(
  pricing: EndpointPricing | undefined,
  mode: PricingMode
): EndpointPricing | undefined {
  return mode === 'worstCase' ? getWorstCaseModelPricing(pricing) : getModelDisplayPricing(pricing);
}
