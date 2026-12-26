import { ai_gateway_config } from '@kilocode/db/schema';
import { CustomPricingConfigSchema, type CustomPricingConfig } from '@kilocode/db/schema-types';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { EMPTY_CUSTOM_PRICING_CONFIG } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing.constants';
import { selectGatewayConfigRow } from '@kilocode/web-shared/lib/ai-gateway/select-gateway-config-row';

/**
 * Returns the stored custom pricing config, or the empty config when none is stored.
 * Throws on an invalid stored config, so the cached getter keeps its last valid
 * value.
 */
export async function readCustomPricingConfig(): Promise<CustomPricingConfig> {
  const config = await selectGatewayConfigRow(readDb, ai_gateway_config.custom_pricing);
  if (!config) return EMPTY_CUSTOM_PRICING_CONFIG;
  return CustomPricingConfigSchema.parse(config);
}

export const getCustomPricingConfig = createCachedFetch(
  readCustomPricingConfig,
  60_000,
  EMPTY_CUSTOM_PRICING_CONFIG,
  { name: 'customPricingConfig' }
);
