import { describe, expect, it } from 'vitest';

import { buildUsageTrendSeries, isAdditiveUsageMetric, OTHER_KEY } from './usage-trend';

const range = { startDate: '2026-12-12T09:00:00Z', endDate: '2026-12-14T10:00:00Z' };
const sparse = {
  effectiveGranularity: 'day' as const,
  timeseries: [
    { datetime: '2026-12-12', value: 21 },
    { datetime: '2026-12-14', value: 37 },
  ],
};

describe('buildUsageTrendSeries', () => {
  it('keeps an inactive day between two days of spend', () => {
    expect(buildUsageTrendSeries(sparse, 'cost', range, range).chartData).toEqual([
      { datetime: '2026-12-12', value: 21 },
      { datetime: '2026-12-13', value: 0 },
      { datetime: '2026-12-14', value: 37 },
    ]);
  });

  it('fills only covered edges and respects the exclusive end', () => {
    const requested = { startDate: '2026-12-01T00:00:00Z', endDate: '2026-12-16T00:00:00Z' };
    const coverage = { startDate: '2026-12-11T11:00:00Z', endDate: '2026-12-17T00:00:00Z' };
    expect(buildUsageTrendSeries(sparse, 'requests', requested, coverage).chartData).toEqual([
      { datetime: '2026-12-11', value: 0 },
      { datetime: '2026-12-12', value: 21 },
      { datetime: '2026-12-13', value: 0 },
      { datetime: '2026-12-14', value: 37 },
      { datetime: '2026-12-15', value: 0 },
    ]);
  });

  it('leaves missing buckets null for averages without inventing measurements', () => {
    const requested = { startDate: '2026-12-01T00:00:00Z', endDate: '2026-12-16T00:00:00Z' };
    expect(buildUsageTrendSeries(sparse, 'avgLatencyMs', requested, undefined).chartData).toEqual([
      { datetime: '2026-12-12', value: 21 },
      { datetime: '2026-12-13', value: null },
      { datetime: '2026-12-14', value: 37 },
    ]);
  });

  it('fills all split additive series including Other without changing their totals', () => {
    const timeseries = Array.from({ length: 12 }, (_, i) => ({
      datetime: '2026-12-12',
      label: `model-${i}`,
      value: i + 1,
    }));
    timeseries.push({ datetime: '2026-12-14', label: 'model-11', value: 5 });
    const result = buildUsageTrendSeries({ ...sparse, timeseries }, 'tokens', range, range);
    expect(result.otherCount).toBe(2);
    expect(result.seriesKeys).toHaveLength(11);
    expect(result.seriesKeys).toContain(OTHER_KEY);
    expect(result.chartData[0]).toMatchObject({ 'model-11': 12, [OTHER_KEY]: 3 });
    expect(result.chartData[1]).toMatchObject({
      datetime: '2026-12-13',
      'model-11': 0,
      [OTHER_KEY]: 0,
    });
    expect(result.chartData[2]).toMatchObject({ 'model-11': 5, 'model-10': 0, [OTHER_KEY]: 0 });
  });

  it('leaves overflow series out of a non-additive metric and keeps missing buckets null', () => {
    const timeseries = Array.from({ length: 12 }, (_, i) => ({
      datetime: '2026-12-12',
      label: `model-${i}`,
      value: (i + 1) / 20,
    }));
    const result = buildUsageTrendSeries({ ...sparse, timeseries }, 'errorRate', range, range);

    expect(result.otherCount).toBe(2);
    expect(result.seriesKeys).toHaveLength(10);
    expect(result.seriesKeys).not.toContain(OTHER_KEY);
    expect(result.chartData[0]).not.toHaveProperty(OTHER_KEY);
    expect(result.chartData[1]).toMatchObject({ datetime: '2026-12-13' });
    for (const key of result.seriesKeys) {
      expect(result.chartData[1]?.[key]).toBeNull();
    }
  });

  it('matches the API UTC hour keys across midnight', () => {
    const hours = { startDate: '2026-12-12T23:00:00Z', endDate: '2026-12-13T02:00:00Z' };
    const data = {
      effectiveGranularity: 'hour' as const,
      timeseries: [{ datetime: '2026-12-13 00:00:00', value: 2 }],
    };
    expect(buildUsageTrendSeries(data, 'requests', hours, hours).chartData).toEqual([
      { datetime: '2026-12-12T23:00:00.000Z', value: 0 },
      { datetime: '2026-12-13T00:00:00.000Z', value: 2 },
      { datetime: '2026-12-13T01:00:00.000Z', value: 0 },
    ]);
  });

  it.each([
    ['week', '2026-12-28', '2027-01-04', '2027-01-11', '2027-01-18'],
    ['month', '2026-12-01', '2027-01-01', '2027-02-01', '2027-03-01'],
  ] as const)(
    'aligns an inactive partial %s at the start of coverage to the UTC bucket boundary',
    // eslint-disable-next-line max-params -- the it.each columns map one-to-one to the covered fields
    (effectiveGranularity, leadingGap, first, gap, last) => {
      const timeseries = [
        { datetime: first, value: 3 },
        { datetime: last, value: 7 },
      ];
      const dates = { startDate: '2026-11-01T00:00:00Z', endDate: `${last}T12:00:00Z` };
      const coverage = { ...dates, startDate: '2026-12-30T12:00:00Z' };
      const result = buildUsageTrendSeries(
        { timeseries, effectiveGranularity },
        'cost',
        dates,
        coverage
      );
      expect(result.chartData).toEqual([
        { datetime: leadingGap, value: 0 },
        timeseries[0],
        { datetime: gap, value: 0 },
        timeseries[1],
      ]);
    }
  );

  it('keeps the empty state for a query with no results', () => {
    expect(
      buildUsageTrendSeries({ ...sparse, timeseries: [] }, 'cost', range, range).chartData
    ).toEqual([]);
  });

  it('classifies additive metrics separately from averages, rates and ratios', () => {
    for (const metric of ['cost', 'requests', 'tokens', 'inputTokens', 'outputTokens'] as const) {
      expect(isAdditiveUsageMetric(metric)).toBe(true);
    }
    for (const metric of [
      'errorRate',
      'avgLatencyMs',
      'avgGenerationTimeMs',
      'costPerRequest',
      'tokensPerRequest',
      'cacheHitRatio',
      'outputInputRatio',
    ] as const) {
      expect(isAdditiveUsageMetric(metric)).toBe(false);
    }
  });
});
