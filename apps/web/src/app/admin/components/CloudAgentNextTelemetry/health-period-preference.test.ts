import { describe, expect, it } from '@jest/globals';
import {
  DEFAULT_HEALTH_PERIOD,
  HEALTH_PERIOD_OPTIONS,
  getHealthPeriodOption,
  isHealthPeriod,
  parseHealthPeriod,
} from './health-period-preference';

describe('Cloud Agent health period preference', () => {
  it('exposes the canonical preset catalog in order with labels and durations', () => {
    expect(HEALTH_PERIOD_OPTIONS).toEqual([
      { value: '1h', label: 'Last hour', durationMs: 60 * 60 * 1000 },
      { value: '3h', label: 'Last 3 hours', durationMs: 3 * 60 * 60 * 1000 },
      { value: '24h', label: 'Last 24 hours', durationMs: 24 * 60 * 60 * 1000 },
      { value: '7d', label: 'Last 7 days', durationMs: 7 * 24 * 60 * 60 * 1000 },
      { value: '14d', label: 'Last 14 days', durationMs: 14 * 24 * 60 * 60 * 1000 },
      { value: '30d', label: 'Last 30 days', durationMs: 30 * 24 * 60 * 60 * 1000 },
    ]);
  });

  it('resolves each catalog option by value', () => {
    for (const option of HEALTH_PERIOD_OPTIONS) {
      expect(getHealthPeriodOption(option.value)).toBe(option);
    }
    expect(() => getHealthPeriodOption('90d' as never)).toThrow();
  });

  it('restores every supported period preset', () => {
    for (const period of ['1h', '3h', '24h', '7d', '14d', '30d']) {
      expect(isHealthPeriod(period)).toBe(true);
      expect(parseHealthPeriod(period)).toBe(period);
    }
  });

  it('rejects unknown and prototype property names', () => {
    for (const value of ['90d', '', 'toString', '__proto__', 'constructor']) {
      expect(isHealthPeriod(value)).toBe(false);
      expect(parseHealthPeriod(value)).toBe(DEFAULT_HEALTH_PERIOD);
    }
  });

  it('defaults to the seven day period for absent or stale values', () => {
    expect(DEFAULT_HEALTH_PERIOD).toBe('7d');
    expect(parseHealthPeriod(null)).toBe(DEFAULT_HEALTH_PERIOD);
    expect(parseHealthPeriod('90d')).toBe(DEFAULT_HEALTH_PERIOD);
    expect(parseHealthPeriod('')).toBe(DEFAULT_HEALTH_PERIOD);
  });
});
