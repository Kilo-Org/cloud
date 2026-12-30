import { describe, expect, it } from 'vitest';

import {
  aiAdoptionDateRange,
  type AIAdoptionTimeseries,
  buildAIAdoptionHistogram,
  latestAIAdoptionScore,
  normalizeAIAdoptionPoints,
  roundAIAdoptionDateRange,
  sortAIAdoptionUserScores,
} from './ai-adoption';

const TIMESERIES: AIAdoptionTimeseries['timeseries'] = [
  { datetime: '2026-12-01T00:00:00.000Z', frequency: 40.4, depth: 20.2, coverage: 10.1 },
  { datetime: '2026-12-02T00:00:00.000Z', frequency: 32, depth: 24, coverage: 14 },
  { datetime: '2026-12-03T00:00:00.000Z', frequency: null, depth: null, coverage: null },
];

describe('roundAIAdoptionDateRange', () => {
  it('snaps the start down and the end up to UTC hour boundaries', () => {
    expect(
      roundAIAdoptionDateRange({
        startDate: '2026-10-21T10:05:03.123Z',
        endDate: '2026-11-20T10:05:03.123Z',
      })
    ).toEqual({
      startDate: '2026-10-21T10:00:00.000Z',
      endDate: '2026-11-20T11:00:00.000Z',
    });
  });

  it('leaves hour-aligned ranges unchanged', () => {
    const aligned = {
      startDate: '2026-11-13T00:00:00.000Z',
      endDate: '2026-11-20T00:00:00.000Z',
    };
    expect(roundAIAdoptionDateRange(aligned)).toEqual(aligned);
  });

  it('builds a rounded rolling 30-day window', () => {
    expect(aiAdoptionDateRange(new Date('2026-12-29T10:15:30.000Z'))).toEqual({
      startDate: '2026-11-29T11:00:00.000Z',
      endDate: '2026-12-29T11:00:00.000Z',
    });
  });
});

describe('normalizeAIAdoptionPoints', () => {
  it('rounds scored days and preserves gap days as null', () => {
    const points = normalizeAIAdoptionPoints(TIMESERIES);

    expect(points[0]).toEqual({
      datetime: '2026-12-01T00:00:00.000Z',
      date: '2026-12-01',
      timestamp: Date.UTC(2026, 11, 1),
      frequency: 40,
      depth: 20,
      coverage: 10,
      total: 71,
    });
    expect(points[1]).toMatchObject({
      date: '2026-12-02',
      frequency: 32,
      depth: 24,
      coverage: 14,
      total: 70,
    });
    expect(points[2]).toEqual({
      datetime: '2026-12-03T00:00:00.000Z',
      date: '2026-12-03',
      timestamp: Date.UTC(2026, 11, 3),
      frequency: null,
      depth: null,
      coverage: null,
      total: null,
    });
  });

  it('treats a partially scored day as a gap rather than a zero score', () => {
    const points = normalizeAIAdoptionPoints([
      { datetime: '2026-12-04T00:00:00.000Z', frequency: null, depth: 20, coverage: 10 },
    ]);

    expect(points[0]).toMatchObject({
      frequency: null,
      depth: null,
      coverage: null,
      total: null,
    });
  });
});

describe('latestAIAdoptionScore', () => {
  it('returns the latest active score instead of a trailing gap day', () => {
    const points = normalizeAIAdoptionPoints(TIMESERIES);
    expect(latestAIAdoptionScore(points)).toBe(70);
  });

  it('returns null when every day is a gap or the window is empty', () => {
    expect(
      latestAIAdoptionScore(
        normalizeAIAdoptionPoints([
          { datetime: '2026-12-03T00:00:00.000Z', frequency: null, depth: null, coverage: null },
        ])
      )
    ).toBeNull();
    expect(latestAIAdoptionScore([])).toBeNull();
  });
});

describe('buildAIAdoptionHistogram', () => {
  it('places scores in 20 five-point buckets and clamps 100 into the last bucket', () => {
    const buckets = buildAIAdoptionHistogram([
      { frequency: 0, depth: 0, coverage: 0, total: 0 },
      { frequency: 4, depth: 0, coverage: 0, total: 4 },
      { frequency: 5, depth: 0, coverage: 0, total: 5 },
      { frequency: 40, depth: 40, coverage: 19, total: 99 },
      { frequency: 40, depth: 40, coverage: 20, total: 100 },
    ]);

    expect(buckets).toHaveLength(20);
    expect(buckets[0]).toMatchObject({ range: '0-5', min: 0, max: 5, count: 2, tone: 'danger' });
    expect(buckets[1]).toMatchObject({ range: '5-10', count: 1 });
    expect(buckets[19]).toMatchObject({
      range: '95-100',
      min: 95,
      max: 100,
      count: 2,
      tone: 'success',
    });
    expect(buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(5);
  });

  it('uses each score band tone', () => {
    const buckets = buildAIAdoptionHistogram([]);
    expect(buckets[4]?.tone).toBe('warn');
    expect(buckets[8]?.tone).toBe('info');
    expect(buckets[12]?.tone).toBe('good');
    expect(buckets[16]?.tone).toBe('success');
  });
});

describe('sortAIAdoptionUserScores', () => {
  it('returns scores descending without mutating the input', () => {
    const input = [
      { frequency: 1, depth: 1, coverage: 1, total: 10 },
      { frequency: 2, depth: 2, coverage: 2, total: 80 },
      { frequency: 3, depth: 3, coverage: 3, total: 45 },
    ];

    const sorted = sortAIAdoptionUserScores(input);

    expect(sorted.map(user => user.total)).toEqual([80, 45, 10]);
    expect(input.map(user => user.total)).toEqual([10, 80, 45]);
  });
});
