import type { CustomPricingConfig } from '@kilocode/db/schema-types';

// Keep this file free of server-only dependencies: the admin Gateway page imports it.

export const EMPTY_CUSTOM_PRICING_CONFIG: CustomPricingConfig = {
  free_models: [],
  expensive_models: [],
};

export function formatPricePerToken(pricePerMillion: number): string {
  return (pricePerMillion / 1_000_000).toFixed(12);
}
