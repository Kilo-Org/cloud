import { describe, expect, test } from '@jest/globals';

import { computeUsageCoverage, type RecordedMonth } from './coverage';

const HOUR_MS = 60 * 60 * 1000;
const ROLLUP_START = '2026-11-01T00:00:00.000Z';

/** The hours in `[from, to)`, i.e. what a month holds when built from `from` up to `to`. */
function hoursBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / HOUR_MS;
}

function month(monthStart: string, hours: number): RecordedMonth {
  return { monthStart, hours };
}

function compute(
  input: Partial<Omit<Parameters<typeof computeUsageCoverage>[0], 'now'>> & { now: string }
): ReturnType<typeof computeUsageCoverage> {
  return computeUsageCoverage({
    months: [],
    latestHour: null,
    rollupStart: ROLLUP_START,
    ...input,
    now: Date.parse(input.now),
  });
}

const FULL_OCT = month('2026-10-01T00:00:00.000Z', 31 * 24);
const FULL_NOV = month('2026-11-01T00:00:00.000Z', 30 * 24);

describe('computeUsageCoverage', () => {
  test('is null when nothing is recorded', () => {
    expect(compute({ now: '2026-12-15T12:30:00.000Z' })).toBeNull();
  });

  test('covers a fully recorded previous month and the current month up to the latest hour', () => {
    expect(
      compute({
        now: '2026-12-15T12:30:00.000Z',
        months: [FULL_NOV, month('2026-12-01T00:00:00.000Z', 14 * 24 + 12)],
        latestHour: '2026-12-15T11:00:00.000Z',
      })
    ).toEqual({ startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-12-15T12:00:00.000Z' });
  });

  test('ends one hour after the latest recorded hour', () => {
    expect(
      compute({
        now: '2026-11-20T00:00:00.000Z',
        months: [month('2026-11-01T00:00:00.000Z', 5)],
        latestHour: '2026-11-01T04:00:00.000Z',
      })
    ).toEqual({ startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-11-01T05:00:00.000Z' });
  });

  test('keeps the previous month covered early in a month, before its last hours are built', () => {
    // At 00:30 on Dec 1 the builder has settled hours only up to Nov 30 21:00.
    expect(
      compute({
        now: '2026-12-01T00:30:00.000Z',
        months: [
          month('2026-11-01T00:00:00.000Z', hoursBetween(ROLLUP_START, '2026-11-30T22:00:00.000Z')),
        ],
        latestHour: '2026-11-30T21:00:00.000Z',
      })
    ).toEqual({ startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-11-30T22:00:00.000Z' });
  });

  test('is null early in a month when the previous month is incomplete and the current one is empty', () => {
    expect(
      compute({
        now: '2026-12-01T00:30:00.000Z',
        months: [month('2026-11-01T00:00:00.000Z', 100)],
        latestHour: '2026-11-30T21:00:00.000Z',
      })
    ).toBeNull();
  });

  test('a gap in an older month cuts coverage at the next month', () => {
    expect(
      compute({
        now: '2026-12-15T12:30:00.000Z',
        rollupStart: '2026-10-01T00:00:00.000Z',
        months: [
          month('2026-10-01T00:00:00.000Z', 31 * 24 - 1),
          FULL_NOV,
          month('2026-12-01T00:00:00.000Z', 14 * 24 + 12),
        ],
        latestHour: '2026-12-15T11:00:00.000Z',
      })
    ).toEqual({ startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-12-15T12:00:00.000Z' });
  });

  test('stops at a gap even when earlier months are complete', () => {
    expect(
      compute({
        now: '2026-12-15T12:30:00.000Z',
        rollupStart: '2026-09-01T00:00:00.000Z',
        months: [
          month('2026-09-01T00:00:00.000Z', 30 * 24),
          month('2026-10-01T00:00:00.000Z', 31 * 24 - 1),
          FULL_NOV,
        ],
        latestHour: '2026-12-15T11:00:00.000Z',
      })
    ).toEqual({ startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-12-15T12:00:00.000Z' });
  });

  test('a month with no recorded hours cuts coverage', () => {
    expect(
      compute({
        now: '2026-12-15T12:30:00.000Z',
        rollupStart: '2026-10-01T00:00:00.000Z',
        months: [FULL_OCT],
        latestHour: '2026-12-15T11:00:00.000Z',
      })
    ).toEqual({ startDate: '2026-12-01T00:00:00.000Z', endDate: '2026-12-15T12:00:00.000Z' });
  });

  test('extends back through consecutive complete months', () => {
    expect(
      compute({
        now: '2026-12-15T12:30:00.000Z',
        rollupStart: '2026-10-01T00:00:00.000Z',
        months: [FULL_OCT, FULL_NOV],
        latestHour: '2026-12-15T11:00:00.000Z',
      })
    ).toEqual({ startDate: '2026-10-01T00:00:00.000Z', endDate: '2026-12-15T12:00:00.000Z' });
  });

  test('a gap in the current month does not cut coverage', () => {
    expect(
      compute({
        now: '2026-12-15T12:30:00.000Z',
        months: [FULL_NOV, month('2026-12-01T00:00:00.000Z', 10)],
        latestHour: '2026-12-15T11:00:00.000Z',
      })
    ).toEqual({ startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-12-15T12:00:00.000Z' });
  });

  test('the first month is expected only from a rollup start in the middle of it', () => {
    const rollupStart = '2026-11-10T00:00:00.000Z';
    expect(
      compute({
        now: '2026-12-15T12:30:00.000Z',
        rollupStart,
        months: [
          month('2026-11-01T00:00:00.000Z', hoursBetween(rollupStart, '2026-12-01T00:00:00.000Z')),
        ],
        latestHour: '2026-12-15T11:00:00.000Z',
      })
    ).toEqual({ startDate: rollupStart, endDate: '2026-12-15T12:00:00.000Z' });
  });

  test('a partial first month is incomplete when it misses an hour after the rollup start', () => {
    const rollupStart = '2026-11-10T00:00:00.000Z';
    expect(
      compute({
        now: '2026-12-15T12:30:00.000Z',
        rollupStart,
        months: [
          month(
            '2026-11-01T00:00:00.000Z',
            hoursBetween(rollupStart, '2026-12-01T00:00:00.000Z') - 1
          ),
        ],
        latestHour: '2026-12-15T11:00:00.000Z',
      })
    ).toEqual({ startDate: '2026-12-01T00:00:00.000Z', endDate: '2026-12-15T12:00:00.000Z' });
  });

  test('never reaches back before the rollup start, whatever older months hold', () => {
    const rollupStart = '2026-11-10T00:00:00.000Z';
    expect(
      compute({
        now: '2026-12-15T12:30:00.000Z',
        rollupStart,
        months: [
          month('2026-09-01T00:00:00.000Z', 30 * 24),
          FULL_OCT,
          month('2026-11-01T00:00:00.000Z', hoursBetween(rollupStart, '2026-12-01T00:00:00.000Z')),
        ],
        latestHour: '2026-12-15T11:00:00.000Z',
      })
    ).toEqual({ startDate: rollupStart, endDate: '2026-12-15T12:00:00.000Z' });
  });

  test('starts at a rollup start in the middle of the current month', () => {
    expect(
      compute({
        now: '2026-12-15T12:30:00.000Z',
        rollupStart: '2026-12-10T00:00:00.000Z',
        months: [month('2026-12-01T00:00:00.000Z', 5 * 24 + 12)],
        latestHour: '2026-12-15T11:00:00.000Z',
      })
    ).toEqual({ startDate: '2026-12-10T00:00:00.000Z', endDate: '2026-12-15T12:00:00.000Z' });
  });

  test('is null when the latest hour is before the start of coverage', () => {
    expect(
      compute({
        now: '2026-12-15T12:30:00.000Z',
        rollupStart: '2026-12-10T00:00:00.000Z',
        months: [month('2026-12-01T00:00:00.000Z', 1)],
        latestHour: '2026-12-02T00:00:00.000Z',
      })
    ).toBeNull();
  });

  test('walks across a year boundary', () => {
    expect(
      compute({
        now: '2027-01-15T12:30:00.000Z',
        rollupStart: '2026-12-01T00:00:00.000Z',
        months: [month('2026-12-01T00:00:00.000Z', 31 * 24)],
        latestHour: '2027-01-15T11:00:00.000Z',
      })
    ).toEqual({ startDate: '2026-12-01T00:00:00.000Z', endDate: '2027-01-15T12:00:00.000Z' });
  });
});
