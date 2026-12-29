import { describe, expect, it } from 'vitest';

import { buildTrendData, OTHER_KEY, type UsageTimeseries } from './usage-trend-data';

const range = { startDate: '2026-12-12T09:00:00Z', endDate: '2026-12-14T10:00:00Z' };
const sparse: UsageTimeseries = {
  effectiveGranularity: 'day',
  timeseries: [
    { datetime: '2026-12-12', value: 21 },
    { datetime: '2026-12-14', value: 37 },
  ],
};

describe('usage trend data', () => {
  it('keeps an inactive day between two days of spend and zero-fills it', () => {
    expect(buildTrendData(sparse, 'cost', range, range).chartData).toEqual([
      { datetime: '2026-12-12', value: 21 },
      { datetime: '2026-12-13', value: 0 },
      { datetime: '2026-12-14', value: 37 },
    ]);
  });

  it('fills only covered edges and respects the exclusive end', () => {
    const requested = { startDate: '2026-12-01T00:00:00Z', endDate: '2026-12-16T00:00:00Z' };
    const coverage = { startDate: '2026-12-11T11:00:00Z', endDate: '2026-12-17T00:00:00Z' };
    expect(buildTrendData(sparse, 'requests', requested, coverage).chartData).toEqual([
      { datetime: '2026-12-11', value: 0 },
      { datetime: '2026-12-12', value: 21 },
      { datetime: '2026-12-13', value: 0 },
      { datetime: '2026-12-14', value: 37 },
      { datetime: '2026-12-15', value: 0 },
    ]);
  });

  it('keeps rate and average gaps null instead of zero-filling them', () => {
    const requested = { startDate: '2026-12-01T00:00:00Z', endDate: '2026-12-16T00:00:00Z' };
    expect(buildTrendData(sparse, 'avgLatencyMs', requested, undefined).chartData).toEqual([
      { datetime: '2026-12-12', value: 21 },
      { datetime: '2026-12-13', value: null },
      { datetime: '2026-12-14', value: 37 },
    ]);
    expect(buildTrendData(sparse, 'errorRate', range, range).chartData).toEqual([
      { datetime: '2026-12-12', value: 21 },
      { datetime: '2026-12-13', value: null },
      { datetime: '2026-12-14', value: 37 },
    ]);
    expect(buildTrendData(sparse, 'cacheHitRatio', range, range).chartData).toEqual([
      { datetime: '2026-12-12', value: 21 },
      { datetime: '2026-12-13', value: null },
      { datetime: '2026-12-14', value: 37 },
    ]);
  });

  it('rolls overflow series past the top ten into Other for total metrics', () => {
    const timeseries = Array.from({ length: 12 }, (_, index) => ({
      datetime: '2026-12-12',
      label: `model-${index}`,
      value: index + 1,
    }));
    timeseries.push({ datetime: '2026-12-14', label: 'model-11', value: 5 });
    const result = buildTrendData({ ...sparse, timeseries }, 'tokens', range, range);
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

  it('leaves overflow series out of averages and rates instead of adding an Other series', () => {
    const timeseries = Array.from({ length: 12 }, (_, index) => ({
      datetime: '2026-12-12',
      label: `model-${index}`,
      value: (index + 1) / 20,
    }));
    for (const metric of [
      'errorRate',
      'avgLatencyMs',
      'cacheHitRatio',
      'outputInputRatio',
    ] as const) {
      const result = buildTrendData({ ...sparse, timeseries }, metric, range, range);
      expect(result.otherCount).toBe(2);
      expect(result.seriesKeys).toHaveLength(10);
      expect(result.seriesKeys).not.toContain(OTHER_KEY);
      expect(result.chartData[0]).not.toHaveProperty(OTHER_KEY);
      expect(result.chartData[1]).toMatchObject({ datetime: '2026-12-13', 'model-11': null });
    }
  });

  it('matches the API’s UTC hour keys across midnight', () => {
    const hours = { startDate: '2026-12-12T23:00:00Z', endDate: '2026-12-13T02:00:00Z' };
    const data: UsageTimeseries = {
      effectiveGranularity: 'hour',
      timeseries: [{ datetime: '2026-12-13 00:00:00', value: 2 }],
    };
    expect(buildTrendData(data, 'requests', hours, hours).chartData).toEqual([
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
    // eslint-disable-next-line max-params -- one tuple row per table-driven case
    (granularity, leadingGap, first, gap, last) => {
      const timeseries = [
        { datetime: first, value: 3 },
        { datetime: last, value: 7 },
      ];
      const dates = { startDate: '2026-11-01T00:00:00Z', endDate: `${last}T12:00:00Z` };
      const coverage = { ...dates, startDate: '2026-12-30T12:00:00Z' };
      const result = buildTrendData(
        { timeseries, effectiveGranularity: granularity },
        'cost',
        dates,
        coverage
      );
      expect(result.chartData).toEqual([
        { datetime: leadingGap, value: 0 },
        { datetime: first, value: 3 },
        { datetime: gap, value: 0 },
        { datetime: last, value: 7 },
      ]);
    }
  );

  it('keeps the empty state for a query with no results', () => {
    expect(buildTrendData({ ...sparse, timeseries: [] }, 'cost', range, range)).toEqual({
      chartData: [],
      seriesKeys: [],
      otherCount: 0,
    });
  });
});
