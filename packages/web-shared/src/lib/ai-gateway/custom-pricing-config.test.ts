import { beforeEach, describe, expect, test } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config } from '@kilocode/db/schema';
import { CustomPricingConfigSchema, type CustomPricingConfig } from '@kilocode/db/schema-types';
import { EMPTY_CUSTOM_PRICING_CONFIG } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing.constants';
import { readCustomPricingConfig } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing-config';

const config: CustomPricingConfig = {
  free_models: ['vendor/model-a', 'vendor/model-b:free'],
  expensive_models: ['vendor/model-pro'],
};

describe('readCustomPricingConfig', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  test('returns the empty config when no config row exists', async () => {
    expect(await readCustomPricingConfig()).toBe(EMPTY_CUSTOM_PRICING_CONFIG);
  });

  test('returns the empty config when the column is null', async () => {
    await db.insert(ai_gateway_config).values({ preferred_models: { models: ['provider/a'] } });
    expect(await readCustomPricingConfig()).toBe(EMPTY_CUSTOM_PRICING_CONFIG);
  });

  test('reads the stored config', async () => {
    await db.insert(ai_gateway_config).values({ custom_pricing: config });
    expect(await readCustomPricingConfig()).toEqual(config);
  });

  test('reads a stored empty config as no free models', async () => {
    await db
      .insert(ai_gateway_config)
      .values({ custom_pricing: { free_models: [], expensive_models: [] } });
    expect(await readCustomPricingConfig()).toEqual(EMPTY_CUSTOM_PRICING_CONFIG);
  });

  test('throws on an invalid stored config', async () => {
    await db.insert(ai_gateway_config).values({
      custom_pricing: { free_models: ['vendor/model-a', 'vendor/model-a'], expensive_models: [] },
    });
    await expect(readCustomPricingConfig()).rejects.toThrow();
  });
});

describe('CustomPricingConfigSchema', () => {
  test('accepts lists of free and expensive models', () => {
    expect(CustomPricingConfigSchema.parse(config)).toEqual(config);
  });

  test('defaults a missing expensive model list to empty', () => {
    expect(CustomPricingConfigSchema.parse({ free_models: ['a/b'] })).toEqual({
      free_models: ['a/b'],
      expensive_models: [],
    });
  });

  test.each([
    ['duplicate models', { free_models: ['a/b', 'a/b'] }],
    ['an uppercase model ID', { free_models: ['A/B'] }],
    ['a latest alias', { free_models: ['~vendor/model-latest'] }],
    ['duplicate expensive models', { expensive_models: ['a/b', 'a/b'] }],
    ['an uppercase expensive model ID', { expensive_models: ['A/B'] }],
    ['an expensive latest alias', { expensive_models: ['~vendor/model-latest'] }],
  ])('rejects %s', (_label, value) => {
    expect(CustomPricingConfigSchema.safeParse(value).success).toBe(false);
  });
});
