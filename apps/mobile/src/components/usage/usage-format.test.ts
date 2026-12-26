import { describe, expect, test } from 'vitest';

import {
  formatComputeAmount,
  formatComputeHourlyRate,
  formatUsageMetric,
  humanizeDimension,
  USAGE_METRIC_OPTIONS,
  usageMetricLabelKey,
} from './usage-format';

describe('humanizeDimension', () => {
  test('turns a slug into words', () => {
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    expect(humanizeDimension('smoke_mode', 'en')).toBe('Smoke Mode');
  });

  test('leaves an empty key alone', () => {
    expect(humanizeDimension('', 'en')).toBe('');
  });

  test("cases with the reader's language, not the runtime default", () => {
    // A Turkish lowercase i upper-cases to İ; a bare toUpperCase() would write
    // "Inspect" to a Turkish reader.
    expect(humanizeDimension('inspect-usage', 'tr')).toBe('İnspect Usage');
    expect(humanizeDimension('inspect-usage', 'en')).toBe('Inspect Usage');
  });
});

describe('usage trend metrics', () => {
  test('exposes all twelve server metrics', () => {
    expect(USAGE_METRIC_OPTIONS).toHaveLength(12);
    expect(USAGE_METRIC_OPTIONS.map(option => option.value)).toEqual([
      'cost',
      'requests',
      'tokens',
      'inputTokens',
      'outputTokens',
      'errorRate',
      'avgLatencyMs',
      'avgGenerationTimeMs',
      'costPerRequest',
      'tokensPerRequest',
      'cacheHitRatio',
      'outputInputRatio',
    ]);
  });

  test('formats every metric in its own unit', () => {
    expect(formatUsageMetric('cost', 1_500_000, 'en')).toBe('$1.50');
    expect(formatUsageMetric('costPerRequest', 4_300, 'en')).toBe('$0.0043');
    expect(formatUsageMetric('requests', 1_234.4, 'en')).toBe('1,234');
    expect(formatUsageMetric('tokens', 1_500_000, 'en')).toBe('1.5M');
    expect(formatUsageMetric('inputTokens', 2_000, 'en')).toBe('2K');
    expect(formatUsageMetric('outputTokens', 500, 'en')).toBe('500');
    expect(formatUsageMetric('errorRate', 0.125, 'en')).toBe('12.5%');
    expect(formatUsageMetric('cacheHitRatio', 0.5, 'en')).toBe('50%');
    expect(formatUsageMetric('avgLatencyMs', 250, 'en')).toBe('250ms');
    expect(formatUsageMetric('avgGenerationTimeMs', 1_500, 'en')).toBe('1.50s');
    expect(formatUsageMetric('tokensPerRequest', 12.6, 'en')).toBe('13');
    expect(formatUsageMetric('outputInputRatio', 0.5, 'en')).toBe('0.50x');
  });

  test('renames only the cost measures for the market estimate basis', () => {
    expect(usageMetricLabelKey('cost', 'cost')).toBe('common.cost');
    expect(usageMetricLabelKey('cost', 'market')).toBe('usage.trend.metrics.marketCost');
    expect(usageMetricLabelKey('costPerRequest', 'market')).toBe(
      'usage.trend.metrics.marketCostPerRequest'
    );
    expect(usageMetricLabelKey('requests', 'market')).toBe('organization.usageStats.requests');
  });
});

describe('formatComputeAmount', () => {
  test('keeps six fraction digits so sub-cent charges stay visible', () => {
    expect(formatComputeAmount(1_234_567, 'en')).toBe('$1.234567');
    expect(formatComputeAmount(744_000, 'en')).toBe('$0.744000');
    expect(formatComputeAmount(0, 'en')).toBe('$0.000000');
  });
});

describe('formatComputeHourlyRate', () => {
  test('reads the per-second rate as the hourly rate the session sheet shows', () => {
    expect(formatComputeHourlyRate(0.2, 'en')).toBe('$7.20');
    expect(formatComputeHourlyRate(0.4, 'en')).toBe('$14.40');
  });

  test('keeps sub-dollar hourly rates in money precision', () => {
    expect(formatComputeHourlyRate(0.05, 'en')).toBe('$1.80');
    expect(formatComputeHourlyRate(0, 'en')).toBe('$0.00');
  });
});
