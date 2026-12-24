import { describe, expect, test } from '@jest/globals';
import type { ModelPricing } from '@kilocode/db/schema-types';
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
  pricing: null,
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

  test.each([-900_000, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'never bills or credits an upstream amount of %p',
    amount => {
      const usage = makeUsage({
        cost_mUsd: amount,
        market_cost: amount,
        nonInferenceCost_mUsd: amount,
        inputTokens: amount,
        outputTokens: amount,
        cacheWriteTokens: amount,
        cacheHitTokens: amount,
        reasoningTokens: amount,
      });

      applyUsagePricing(usage, makeContext());

      expect(usage).toMatchObject({
        cost_mUsd: 0,
        market_cost: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheWriteTokens: 0,
        cacheHitTokens: 0,
      });
      expect(usage.nonInferenceCost_mUsd).toBeUndefined();
      expect(usage.reasoningTokens).toBeUndefined();
    }
  );

  test('rounds a fractional token count to the integer the ledger stores', () => {
    const usage = makeUsage({ inputTokens: 10.6 });

    applyUsagePricing(usage, makeContext());

    expect(usage.inputTokens).toBe(11);
  });

  describe('route pricing', () => {
    const pricing: ModelPricing = [
      {
        start_context_length: 0,
        input: 2,
        output: 8,
        cache_read: 0.5,
      },
      {
        start_context_length: 200_000,
        input: 4,
        output: 16,
        cache_read: 1,
      },
    ];

    test('direct BYOK estimates only missing inference and keeps gateway extras out of the quote', () => {
      const context = makeContext({ provider: 'direct-byok', user_byok: true, pricing });
      const extras = { cost_mUsd: 7000, nonInferenceCost_mUsd: 7000 };
      const missing = makeUsage(extras);
      const quotedZero = makeUsage({ ...extras, market_cost: 7000 });

      expect(applyUsagePricing(missing, context)).toBe(0.28);
      expect(missing).toMatchObject({ cost_mUsd: 0, market_cost: 287_000 });
      expect(applyUsagePricing(quotedZero, context)).toBeUndefined();
      expect(quotedZero).toMatchObject({ cost_mUsd: 0, market_cost: 7000 });
    });

    test('direct BYOK keeps a reported inference charge even without a separate market cost', () => {
      const usage = makeUsage({ cost_mUsd: 9000, nonInferenceCost_mUsd: 7000 });
      const context = makeContext({ provider: 'direct-byok', user_byok: true, pricing });

      expect(applyUsagePricing(usage, context)).toBeUndefined();
      expect(usage).toMatchObject({ cost_mUsd: 0, market_cost: 9000 });
    });

    test('direct BYOK discards an estimate that overflows only after adding extras', () => {
      const usage = makeUsage({ cost_mUsd: 1, nonInferenceCost_mUsd: 1, inputTokens: 1 });
      const context = makeContext({
        provider: 'direct-byok',
        user_byok: true,
        pricing: [{ start_context_length: 0, input: Number.MAX_SAFE_INTEGER, output: 0 }],
      });

      expect(applyUsagePricing(usage, context)).toBeUndefined();
      expect(usage).toMatchObject({ cost_mUsd: 0, market_cost: 1 });
    });

    test('bills the tier reached by the input tokens instead of the upstream cost', () => {
      const usage = makeUsage({
        cost_mUsd: 700,
        inputTokens: 100_000,
        cacheHitTokens: 40_000,
        cacheWriteTokens: 10_000,
        outputTokens: 10_000,
      });

      applyUsagePricing(usage, makeContext({ provider: 'custom', pricing }));

      expect(usage.cost_mUsd).toBe(50_000 * 2 + 10_000 * 2 + 40_000 * 0.5 + 10_000 * 8);
      expect(usage.market_cost).toBe(700);
    });

    test('keeps the upstream cost when the custom price exceeds what the ledger can record', () => {
      const usage = makeUsage({ cost_mUsd: 700, inputTokens: Number.MAX_SAFE_INTEGER });

      applyUsagePricing(usage, makeContext({ provider: 'custom', pricing }));

      expect(usage).toMatchObject({ cost_mUsd: 700, market_cost: 700 });
    });

    test('bills a later tier once the input reaches its start', () => {
      const usage = makeUsage({ cost_mUsd: 0, inputTokens: 250_000, outputTokens: 1000 });

      applyUsagePricing(usage, makeContext({ provider: 'custom', pricing }));

      expect(usage.cost_mUsd).toBe(250_000 * 4 + 1000 * 16);
    });

    test('charges non-inference costs on top of the tiered cost', () => {
      const usage = makeUsage({
        cost_mUsd: 907_000,
        nonInferenceCost_mUsd: 7000,
        inputTokens: 100_000,
        outputTokens: 10_000,
      });

      expect(
        applyUsagePricing(usage, makeContext({ provider: 'custom', pricing }))
      ).toBeUndefined();

      expect(usage.cost_mUsd).toBe(100_000 * 2 + 10_000 * 8 + 7000);
      expect(usage.market_cost).toBe(907_000);
    });
  });
});
