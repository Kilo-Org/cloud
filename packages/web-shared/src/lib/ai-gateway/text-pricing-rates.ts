import type { EndpointPricing } from './providers/openrouter/display-pricing';

export type TextPricingRates = {
  inputRate: number;
  outputRate: number;
  requestCost: number;
};

/**
 * Per-token rates for a text request under one price: the prompt rate plus the
 * worse of the cache read/write rates for input, the completion rate plus the
 * reasoning rate for output, and the per-request fee. `null` when the price is
 * missing or unusable.
 */
export function pricedRates(pricing: EndpointPricing | undefined): TextPricingRates | null {
  if (!pricing) return null;
  const values = [
    pricing.prompt,
    pricing.completion,
    pricing.request ?? '0',
    pricing.input_cache_write ?? '0',
    pricing.input_cache_read ?? '0',
    pricing.internal_reasoning ?? '0',
  ].map(Number);
  if (values.some(value => !Number.isFinite(value) || value < 0)) return null;
  return {
    inputRate: values[0] + Math.max(values[3], values[4]),
    outputRate: values[1] + values[5],
    requestCost: values[2],
  };
}

/** {@link pricedRates} for a caller that cannot proceed without a price. */
export function textPricingRates(pricing: EndpointPricing | undefined): TextPricingRates {
  if (!pricing) throw new Error('Model has an unpriced route');
  const rates = pricedRates(pricing);
  if (!rates) throw new Error('Model has invalid pricing');
  return rates;
}
