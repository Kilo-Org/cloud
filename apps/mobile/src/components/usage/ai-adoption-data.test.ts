import { describe, expect, it } from 'vitest';

import {
  buildAIAdoptionChartData,
  buildAIAdoptionHistogram,
  latestAIAdoptionScore,
  sortAIAdoptionUserScores,
} from './ai-adoption-data';

function point(
  day: string,
  ...[frequency, depth, coverage]: [number | null, number | null, number | null]
) {
  return { datetime: `${day}T00:00:00.000Z`, frequency, depth, coverage };
}

describe('buildAIAdoptionChartData', () => {
  it('rounds scored days and keeps null-activity days as gaps', () => {
    const days = buildAIAdoptionChartData([
      point('2026-12-01', 12.4, 18.6, 5.2),
      point('2026-12-02', null, null, null),
      point('2026-12-03', 10, null, 4),
    ]);

    expect(days).toEqual([
      {
        datetime: '2026-12-01T00:00:00.000Z',
        day: '2026-12-01',
        timestamp: Date.UTC(2026, 11, 1),
        frequency: 12,
        depth: 19,
        coverage: 5,
        total: 36,
      },
      {
        datetime: '2026-12-02T00:00:00.000Z',
        day: '2026-12-02',
        timestamp: Date.UTC(2026, 11, 2),
        frequency: null,
        depth: null,
        coverage: null,
        total: null,
      },
      {
        datetime: '2026-12-03T00:00:00.000Z',
        day: '2026-12-03',
        timestamp: Date.UTC(2026, 11, 3),
        frequency: null,
        depth: null,
        coverage: null,
        total: null,
      },
    ]);
  });
});

describe('latestAIAdoptionScore', () => {
  it('returns the latest scored day while skipping trailing gaps', () => {
    const days = buildAIAdoptionChartData([
      point('2026-12-01', 10, 10, 5),
      point('2026-12-02', 28, 30, 12),
      point('2026-12-03', null, null, null),
      point('2026-12-04', null, null, null),
    ]);

    expect(latestAIAdoptionScore(days)).toBe(70);
  });

  it('returns null when no day has a score', () => {
    const days = buildAIAdoptionChartData([
      point('2026-12-01', null, null, null),
      point('2026-12-02', 10, null, 5),
    ]);

    expect(latestAIAdoptionScore(days)).toBeNull();
  });
});

describe('buildAIAdoptionHistogram', () => {
  it('creates 20 five-point buckets with semantic tones and inclusive top bucket', () => {
    const buckets = buildAIAdoptionHistogram([
      { frequency: 0, depth: 0, coverage: 0, total: 0 },
      { frequency: 2, depth: 2, coverage: 0.9, total: 4.9 },
      { frequency: 2, depth: 2, coverage: 1, total: 5 },
      { frequency: 20, depth: 20, coverage: 10, total: 50 },
      { frequency: 35, depth: 35, coverage: 20, total: 90 },
      { frequency: 40, depth: 40, coverage: 20, total: 100 },
    ]);

    expect(buckets).toHaveLength(20);
    expect(buckets[0]).toEqual({ min: 0, max: 5, count: 2, tone: 'danger' });
    expect(buckets[1]).toEqual({ min: 5, max: 10, count: 1, tone: 'danger' });
    expect(buckets[4]).toMatchObject({ min: 20, max: 25, tone: 'warn' });
    expect(buckets[10]).toMatchObject({ min: 50, max: 55, count: 1, tone: 'info' });
    expect(buckets[18]).toMatchObject({ min: 90, max: 95, count: 1, tone: 'positive' });
    expect(buckets[19]).toMatchObject({ min: 95, max: 100, count: 1, tone: 'positive' });
  });
});

describe('sortAIAdoptionUserScores', () => {
  it('sorts descending without mutating the cached array', () => {
    const scores = [
      { frequency: 10, depth: 10, coverage: 5, total: 25 },
      { frequency: 20, depth: 20, coverage: 10, total: 50 },
    ];
    const sorted = sortAIAdoptionUserScores(scores);

    expect(sorted.map(score => score.total)).toEqual([50, 25]);
    expect(scores.map(score => score.total)).toEqual([25, 50]);
  });
});
