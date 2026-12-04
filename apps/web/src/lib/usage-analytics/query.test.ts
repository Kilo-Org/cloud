import { describe, expect, test } from '@jest/globals';

import { planRollupSegments, type RollupSegment } from '@/lib/usage-analytics/query';

function hourly(start: string, end: string): RollupSegment {
  return { table: 'usage_hourly', start, end };
}

function daily(start: string, end: string): RollupSegment {
  return { table: 'usage_daily', start, end };
}

describe('planRollupSegments', () => {
  test('reads the whole window from usage_hourly when no day is built', () => {
    const window = { start: '2026-11-10T00:00:00.000Z', end: '2026-11-13T00:00:00.000Z' };

    expect(planRollupSegments(window, new Set())).toEqual([hourly(window.start, window.end)]);
  });

  test('reads a window of built days from usage_daily only', () => {
    const window = { start: '2026-11-10T00:00:00.000Z', end: '2026-11-12T00:00:00.000Z' };

    expect(planRollupSegments(window, new Set(['2026-11-10', '2026-11-11']))).toEqual([
      daily(window.start, window.end),
    ]);
  });

  test('reads a partial first day and an unbuilt newest day from usage_hourly', () => {
    const window = { start: '2026-11-10T06:00:00.000Z', end: '2026-11-14T12:00:00.000Z' };
    const days = new Set(['2026-11-11', '2026-11-12', '2026-11-13']);

    expect(planRollupSegments(window, days)).toEqual([
      hourly('2026-11-10T06:00:00.000Z', '2026-11-11T00:00:00.000Z'),
      daily('2026-11-11T00:00:00.000Z', '2026-11-14T00:00:00.000Z'),
      hourly('2026-11-14T00:00:00.000Z', '2026-11-14T12:00:00.000Z'),
    ]);
  });

  test('reads an unbuilt day inside a run of built days from usage_hourly', () => {
    const window = { start: '2026-11-10T00:00:00.000Z', end: '2026-11-15T00:00:00.000Z' };
    const days = new Set(['2026-11-10', '2026-11-11', '2026-11-13', '2026-11-14']);

    expect(planRollupSegments(window, days)).toEqual([
      daily('2026-11-10T00:00:00.000Z', '2026-11-12T00:00:00.000Z'),
      hourly('2026-11-12T00:00:00.000Z', '2026-11-13T00:00:00.000Z'),
      daily('2026-11-13T00:00:00.000Z', '2026-11-15T00:00:00.000Z'),
    ]);
  });

  test('alternates between tables for every other built day', () => {
    const window = { start: '2026-11-10T00:00:00.000Z', end: '2026-11-15T00:00:00.000Z' };
    const days = new Set(['2026-11-11', '2026-11-13']);

    expect(planRollupSegments(window, days)).toEqual([
      hourly('2026-11-10T00:00:00.000Z', '2026-11-11T00:00:00.000Z'),
      daily('2026-11-11T00:00:00.000Z', '2026-11-12T00:00:00.000Z'),
      hourly('2026-11-12T00:00:00.000Z', '2026-11-13T00:00:00.000Z'),
      daily('2026-11-13T00:00:00.000Z', '2026-11-14T00:00:00.000Z'),
      hourly('2026-11-14T00:00:00.000Z', '2026-11-15T00:00:00.000Z'),
    ]);
  });

  test('merges adjacent built days into one segment', () => {
    const window = { start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z' };
    const days = new Set(
      Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)
    );

    expect(planRollupSegments(window, days)).toEqual([daily(window.start, window.end)]);
  });

  test('ignores a built day the window only partly covers', () => {
    const window = { start: '2026-11-10T06:00:00.000Z', end: '2026-11-12T18:00:00.000Z' };
    const days = new Set(['2026-11-10', '2026-11-11', '2026-11-12']);

    expect(planRollupSegments(window, days)).toEqual([
      hourly('2026-11-10T06:00:00.000Z', '2026-11-11T00:00:00.000Z'),
      daily('2026-11-11T00:00:00.000Z', '2026-11-12T00:00:00.000Z'),
      hourly('2026-11-12T00:00:00.000Z', '2026-11-12T18:00:00.000Z'),
    ]);
  });

  test('ignores built days outside the window', () => {
    const window = { start: '2026-11-10T00:00:00.000Z', end: '2026-11-11T00:00:00.000Z' };
    const days = new Set(['2026-11-09', '2026-11-11']);

    expect(planRollupSegments(window, days)).toEqual([hourly(window.start, window.end)]);
  });

  test('reads a window inside one day from usage_hourly even when the day is built', () => {
    const window = { start: '2026-11-10T03:00:00.000Z', end: '2026-11-10T09:00:00.000Z' };

    expect(planRollupSegments(window, new Set(['2026-11-10']))).toEqual([
      hourly(window.start, window.end),
    ]);
  });

  test('has no segment for an empty window', () => {
    const window = { start: '2026-11-10T00:00:00.000Z', end: '2026-11-10T00:00:00.000Z' };

    expect(planRollupSegments(window, new Set(['2026-11-10']))).toEqual([]);
  });
});
