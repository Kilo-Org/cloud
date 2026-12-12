import { describe, expect, test } from '@jest/globals';
import type { CustomPricingTiers } from '@kilocode/db/schema-types';
import type { JustTheCostsUsageStats } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { applyUsagePricing } from '@kilocode/web-shared/lib/ai-gateway/usage-cost';

const makeUsage = (overrides: Partial<JustTheCostsUsageStats> = {}): JustTheCostsUsageStats => ({
  cost_mUsd: 900_000,
  inputTokens: 100_000,
  outputTokens: 10_000,
  cacheWriteTokens: 0,
  cacheHitTokens: 0,
  is_byok: false,
  ...overrides,
});

const makeContext = (
  overrides: Partial<Parameters<typeof applyUsagePricing>[1]> = {}
): Parameters<typeof applyUsagePricing>[1] => ({
  requested_model: 'openai/gpt-4.1',
  provider: 'openrouter',
  is_free: false,
  user_byok: false,
  custom_llm_pricing: null,
  ...overrides,
});

describe('applyUsagePricing', () => {
  test('preserves paid upstream cost while recording market cost', () => {
    const usage = makeUsage();

    applyUsagePricing(usage, makeContext());

    expect(usage).toEqual(makeUsage({ market_cost: 900_000 }));
  });

  test('preserves an existing market cost when upstream pricing is unchanged', () => {
    const usage = makeUsage({ market_cost: 1_200_000 });

    applyUsagePricing(usage, makeContext());

    expect(usage.market_cost).toBe(1_200_000);
    expect(usage.cost_mUsd).toBe(900_000);
  });

  test('does not treat upstream system BYOK as user BYOK', () => {
    const usage = makeUsage({ is_byok: true });

    applyUsagePricing(usage, makeContext());

    expect(usage.cost_mUsd).toBe(900_000);
  });

  test.each([
    { label: 'free', context: makeContext({ is_free: true }) },
    { label: 'user BYOK', context: makeContext({ user_byok: true }) },
    { label: 'ChatGPT', context: makeContext({ provider: 'openai-chatgpt' }) },
    { label: 'Claude organization', context: makeContext({ provider: 'claude-billing' }) },
  ])('zeroes billed cost for $label while preserving market cost', ({ context }) => {
    const usage = makeUsage();

    applyUsagePricing(usage, context);

    expect(usage.cost_mUsd).toBe(0);
    expect(usage.market_cost).toBe(900_000);
  });

  describe('custom LLM pricing', () => {
    const customLlmPricing: CustomPricingTiers = [
      {
        start_context_length: 0,
        pricing: {
          prompt_per_million: 2,
          completion_per_million: 8,
          input_cache_read_per_million: 0.5,
          input_cache_write_per_million: null,
        },
      },
      {
        start_context_length: 200_000,
        pricing: {
          prompt_per_million: 4,
          completion_per_million: 16,
          input_cache_read_per_million: 1,
          input_cache_write_per_million: null,
        },
      },
    ];

    test('bills the tier reached by the input tokens instead of the upstream cost', () => {
      const usage = makeUsage({
        cost_mUsd: 700,
        inputTokens: 100_000,
        cacheHitTokens: 40_000,
        cacheWriteTokens: 10_000,
        outputTokens: 10_000,
      });

      applyUsagePricing(
        usage,
        makeContext({ provider: 'custom', custom_llm_pricing: customLlmPricing })
      );

      expect(usage.cost_mUsd).toBe(50_000 * 2 + 10_000 * 2 + 40_000 * 0.5 + 10_000 * 8);
      expect(usage.market_cost).toBe(700);
    });

    test('bills a later tier once the input reaches its start', () => {
      const usage = makeUsage({ cost_mUsd: 0, inputTokens: 250_000, outputTokens: 1000 });

      applyUsagePricing(
        usage,
        makeContext({ provider: 'custom', custom_llm_pricing: customLlmPricing })
      );

      expect(usage.cost_mUsd).toBe(250_000 * 4 + 1000 * 16);
    });

    test('charges non-inference costs on top of the tiered cost', () => {
      const usage = makeUsage({
        cost_mUsd: 907_000,
        nonInferenceCost_mUsd: 7000,
        inputTokens: 100_000,
        outputTokens: 10_000,
      });

      applyUsagePricing(
        usage,
        makeContext({ provider: 'custom', custom_llm_pricing: customLlmPricing })
      );

      expect(usage.cost_mUsd).toBe(100_000 * 2 + 10_000 * 8 + 7000);
      expect(usage.market_cost).toBe(907_000);
    });
  });
});
