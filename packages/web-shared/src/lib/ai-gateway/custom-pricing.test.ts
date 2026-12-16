import { describe, expect, test } from '@jest/globals';
import { captureMessage } from '@sentry/nextjs';
import type { CustomPricingTiers } from '@kilocode/db/schema-types';
import type { JustTheCostsUsageStats } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { applyPricingTiers } from './custom-pricing.constants';
import { calculateTieredCost_mUsd, resolveRequestPricing } from './custom-pricing';
import { REPORT_WINDOW_MS } from './report-window';

jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));

const makeUsage = (overrides: Partial<JustTheCostsUsageStats> = {}): JustTheCostsUsageStats => ({
  cost_mUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheWriteTokens: 0,
  cacheHitTokens: 0,
  is_byok: false,
  ...overrides,
});

const promptPricing = (prompt_per_million: number) => ({
  prompt_per_million,
  completion_per_million: 0,
  input_cache_read_per_million: null,
  input_cache_write_per_million: null,
});

const windowTiers: CustomPricingTiers = [
  {
    start_context_length: 0,
    pricing: {
      prompt_per_million: 1,
      completion_per_million: 2,
      input_cache_read_per_million: 0.5,
      input_cache_write_per_million: 1.5,
    },
  },
];

const contextTiers: CustomPricingTiers = [
  {
    start_context_length: 0,
    pricing: {
      prompt_per_million: 1,
      completion_per_million: 2,
      input_cache_read_per_million: null,
      input_cache_write_per_million: null,
    },
  },
  {
    start_context_length: 1_000,
    pricing: {
      prompt_per_million: 10,
      completion_per_million: 20,
      input_cache_read_per_million: null,
      input_cache_write_per_million: null,
    },
  },
];

describe('tiered pricing', () => {
  test('shows the first tier as the model list price', () => {
    expect(
      applyPricingTiers(
        {
          prompt: '999',
          completion: '999',
          input_cache_read: '999',
          input_cache_write: '999',
          request: '0.5',
        },
        [
          {
            start_context_length: 0,
            pricing: {
              prompt_per_million: 0.75,
              completion_per_million: 3.75,
              input_cache_read_per_million: 0.075,
              input_cache_write_per_million: null,
            },
          },
        ]
      )
    ).toEqual({
      prompt: '0.000000750000',
      completion: '0.000003750000',
      input_cache_read: '0.000000075000',
      input_cache_write: undefined,
      request: '0.5',
    });
  });

  test('prices cache tokens at their own rates and rounds to whole microdollars', () => {
    expect(
      calculateTieredCost_mUsd(
        [
          {
            start_context_length: 0,
            pricing: {
              prompt_per_million: 2,
              completion_per_million: 10,
              input_cache_read_per_million: 0.1,
              input_cache_write_per_million: 0.1875,
            },
          },
        ],
        'vendor/model',
        makeUsage({
          inputTokens: 1_000,
          outputTokens: 100,
          cacheHitTokens: 200,
          cacheWriteTokens: 300,
        })
      )
    ).toBe(Math.round(500 * 2 + 100 * 10 + 200 * 0.1 + 300 * 0.1875));
  });

  test('selects the tier reached by the input tokens', () => {
    expect(
      calculateTieredCost_mUsd(contextTiers, 'vendor/model', makeUsage({ inputTokens: 999 }))
    ).toBe(999);
    expect(
      calculateTieredCost_mUsd(
        contextTiers,
        'vendor/model',
        makeUsage({ inputTokens: 1_000, outputTokens: 10 })
      )
    ).toBe(10_000 + 200);
  });

  test.each([
    { reasoningRate: undefined, reasoningTokens: 6, cost: 20 },
    { reasoningRate: 0, reasoningTokens: 6, cost: 8 },
    { reasoningRate: 5, reasoningTokens: 6, cost: 38 },
    { reasoningRate: 5, reasoningTokens: 11, cost: 50 },
    { reasoningRate: 5, reasoningTokens: -1, cost: 20 },
  ])(
    'prices $reasoningTokens reasoning tokens within 10 output tokens at $reasoningRate',
    ({ reasoningRate, reasoningTokens, cost }) => {
      const pricing = { ...windowTiers[0].pricing, reasoning_per_million: reasoningRate };
      expect(
        calculateTieredCost_mUsd(
          [{ start_context_length: 0, pricing }],
          'vendor/model',
          makeUsage({ outputTokens: 10, reasoningTokens })
        )
      ).toBe(cost);
    }
  );

  test('skips a provider’s weekday surcharge on Chinese public holidays only when specified', () => {
    const base = windowTiers[0];
    const peak = { days: [5], start: '01:00', end: '04:00', multiplier: 2 };
    const tiers: CustomPricingTiers = [
      { ...base, time_adjustments: [{ ...peak, exclude_holidays: 'CN' }] },
    ];
    const holiday = new Date('2027-01-01T02:00:00Z');
    const ordinary = new Date('2027-01-08T02:00:00Z');
    expect(resolveRequestPricing(tiers, holiday)[0].pricing).toEqual(base.pricing);
    expect(resolveRequestPricing(tiers, ordinary)[0].pricing.prompt_per_million).toBe(
      base.pricing.prompt_per_million * 2
    );
    expect(
      resolveRequestPricing([{ ...base, time_adjustments: [peak] }], holiday)[0].pricing
        .prompt_per_million
    ).toBe(base.pricing.prompt_per_million * 2);
  });

  test('uses the request UTC day and half-open time window of the reached context tier', () => {
    const tiers: CustomPricingTiers = [
      contextTiers[0],
      {
        start_context_length: 10,
        pricing: { ...windowTiers[0].pricing, reasoning_per_million: 6 },
        time_adjustments: [
          { days: [0], start: '12:30', end: '18:00', multiplier: 2 },
          {
            days: [0],
            start: '18:00',
            end: '24:00',
            pricing: { ...promptPricing(3), completion_per_million: 4 },
          },
        ],
      },
    ];
    const usage = makeUsage({
      inputTokens: 10,
      cacheHitTokens: 2,
      cacheWriteTokens: 2,
      outputTokens: 10,
      reasoningTokens: 6,
    });
    const costAt = (time: string) =>
      calculateTieredCost_mUsd(resolveRequestPricing(tiers, new Date(time)), 'vendor/model', usage);
    // Base: 6 uncached + 2 reads × 0.5 + 2 writes × 1.5 + 4 visible × 2 + 6 reasoning × 6.
    expect(costAt('2026-12-13T12:29:59Z')).toBe(54);
    expect(costAt('2026-12-13T12:30:00Z')).toBe(108);
    expect(costAt('2026-12-13T18:00:00Z')).toBe(70);
    expect(costAt('2026-12-14T00:59:59+01:00')).toBe(70);
    expect(costAt('2026-12-14T12:30:00Z')).toBe(54);
  });

  test('reports invalid negative uncached token counts', () => {
    const captureMessageMock = jest.mocked(captureMessage);
    captureMessageMock.mockClear();

    const cost_mUsd = calculateTieredCost_mUsd(
      windowTiers,
      'vendor/model',
      makeUsage({ inputTokens: 10, cacheHitTokens: 20 })
    );

    expect(cost_mUsd).toBe(Math.round(20 * 0.5));
    expect(captureMessageMock).toHaveBeenCalledWith(
      'SUSPICIOUS: negative uncached input tokens for custom pricing',
      expect.objectContaining({
        level: 'error',
        extra: expect.objectContaining({ model: 'vendor/model' }),
      })
    );
  });

  test('reports a repeated negative-token anomaly once per model and report window', () => {
    const captureMessageMock = jest.mocked(captureMessage);
    captureMessageMock.mockClear();
    jest.useFakeTimers();
    const usage = makeUsage({ inputTokens: 10, cacheHitTokens: 20 });

    try {
      jest.setSystemTime(new Date('2031-01-01T00:00:00Z'));
      const start = Date.now();
      expect(calculateTieredCost_mUsd(windowTiers, 'test/window-a', usage)).toBe(10);
      expect(captureMessageMock).toHaveBeenCalledTimes(1);

      // The same model inside the window is suppressed, whatever the failing usage.
      jest.setSystemTime(start + 1_000);
      calculateTieredCost_mUsd(windowTiers, 'test/window-a', { ...usage, inputTokens: 1_000 });
      calculateTieredCost_mUsd(windowTiers, 'test/window-a', usage);
      expect(captureMessageMock).toHaveBeenCalledTimes(1);

      // A different model reports independently inside the same window.
      jest.setSystemTime(start + 1_000);
      calculateTieredCost_mUsd(windowTiers, 'test/window-b', usage);
      expect(captureMessageMock).toHaveBeenCalledTimes(2);

      // After the window, the first model reports again.
      jest.setSystemTime(start + REPORT_WINDOW_MS);
      calculateTieredCost_mUsd(windowTiers, 'test/window-a', usage);
      expect(captureMessageMock).toHaveBeenCalledTimes(3);
      expect(captureMessageMock).toHaveBeenLastCalledWith(
        'SUSPICIOUS: negative uncached input tokens for custom pricing',
        expect.objectContaining({
          level: 'error',
          extra: expect.objectContaining({ model: 'test/window-a', usage }),
        })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test('requires the first tier to start at zero', () => {
    expect(() =>
      calculateTieredCost_mUsd(
        [{ start_context_length: 1, pricing: promptPricing(1) }],
        'vendor/model',
        makeUsage({ inputTokens: 100 })
      )
    ).toThrow('The first pricing tier must start at context length 0');
  });

  test('requires tiers to be ordered by ascending start context length', () => {
    expect(() =>
      calculateTieredCost_mUsd(
        [
          { start_context_length: 0, pricing: promptPricing(1) },
          { start_context_length: 200, pricing: promptPricing(2) },
          { start_context_length: 100, pricing: promptPricing(3) },
        ],
        'vendor/model',
        makeUsage({ inputTokens: 100 })
      )
    ).toThrow('Pricing tiers must be ordered by ascending start context length');
  });
});
