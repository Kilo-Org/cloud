import { describe, expect, test } from '@jest/globals';
import {
  baselineWindow,
  matchBaselineBenchmark,
  selectBaselineWinner,
} from './savings-baseline-policy';

describe('baselineWindow', () => {
  test('uses exactly 30 complete UTC days at midnight and during a day', () => {
    for (const end of ['2026-12-08T00:00:00Z', '2026-12-08T23:59:59.999Z']) {
      expect(baselineWindow(new Date(end))).toEqual({
        start: '2026-11-08T00:00:00.000Z',
        end: '2026-12-08T00:00:00.000Z',
      });
    }
  });

  test('floors in UTC across a local date boundary and a leap day', () => {
    expect(baselineWindow(new Date('2026-12-08T00:30:00+02:00'))).toEqual({
      start: '2026-11-07T00:00:00.000Z',
      end: '2026-12-07T00:00:00.000Z',
    });
    expect(baselineWindow(new Date('2024-03-01T04:00:00-05:00'))).toEqual({
      start: '2024-01-31T00:00:00.000Z',
      end: '2024-03-01T00:00:00.000Z',
    });
  });

  test('rejects an invalid date', () => {
    expect(() => baselineWindow(new Date('invalid'))).toThrow(RangeError);
  });
});

describe('selectBaselineWinner', () => {
  test('ranks billed totals without losing precision or requiring sorted entries', () => {
    expect(
      selectBaselineWinner(
        new Map([
          ['runner', BigInt('9007199254740992')],
          ['winner', BigInt('9007199254740993')],
          ['third', BigInt(99)],
        ])
      )
    ).toBe('winner');
  });

  test('only a first-place tie makes the rank unavailable', () => {
    expect(
      selectBaselineWinner(
        new Map([
          ['a', BigInt(10)],
          ['b', BigInt(10)],
        ])
      )
    ).toBeNull();
    expect(
      selectBaselineWinner(
        new Map([
          ['a', BigInt(10)],
          ['b', BigInt(10)],
          ['c', BigInt(11)],
        ])
      )
    ).toBe('c');
  });

  test('empty, zero, and negative billed totals are unavailable', () => {
    expect(selectBaselineWinner(new Map())).toBeNull();
    expect(
      selectBaselineWinner(
        new Map([
          ['a', BigInt(0)],
          ['b', BigInt(-100)],
        ])
      )
    ).toBeNull();
  });
});

describe('matchBaselineBenchmark', () => {
  test('a missing winning benchmark never substitutes a covered lower rank', () => {
    expect(matchBaselineBenchmark('uncovered', [{ model: 'covered', variant: null }])).toBeNull();
  });

  test('matches exactly one default benchmark and preserves its measured values', () => {
    const candidate = { model: 'winner', variant: null, avgCostUsd: 0.5 };
    expect(matchBaselineBenchmark('winner', [candidate])).toBe(candidate);
    expect(matchBaselineBenchmark('winner', [candidate, candidate])).toBeNull();
    expect(matchBaselineBenchmark('winner', [{ model: 'winner', variant: 'high' }])).toBeNull();
  });

  test('uses the existing rolling-deploy variant contract for legacy benchmark rows', () => {
    expect(
      matchBaselineBenchmark('winner', [{ model: 'winner', reasoningEffort: 'high' }])
    ).toBeNull();
    expect(
      matchBaselineBenchmark('winner', [
        { model: 'winner', variant: null, reasoningEffort: 'high' },
      ])
    ).toBeNull();
    const legacyDefault = { model: 'winner', reasoningEffort: null };
    expect(matchBaselineBenchmark('winner', [legacyDefault])).toBe(legacyDefault);
    expect(
      matchBaselineBenchmark('winner', [legacyDefault, { model: 'winner', variant: null }])
    ).toBeNull();
  });
});
