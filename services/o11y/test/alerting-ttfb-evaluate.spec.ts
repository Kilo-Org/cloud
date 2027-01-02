import { describe, it, expect } from 'vitest';
import { computeBurnRate } from '../src/alerting/evaluate';

describe('TTFB burn-rate computation', () => {
  it('computes correct burn rate for TTFB SLO of 0.95', () => {
    // 10% of requests exceed threshold with 95% SLO => 0.10 / 0.05 = 2.0
    expect(computeBurnRate(0.1, 0.95)).toBeCloseTo(2.0);
  });

  it('trips page-level burn rate (14.4x) when slow fraction is high', () => {
    // Need burn rate >= 14.4 with SLO 0.95: slowFraction >= 14.4 * 0.05 = 0.72
    const slowFraction = 0.72;
    const burnRate = computeBurnRate(slowFraction, 0.95);
    expect(burnRate).toBeCloseTo(14.4);
  });

  it('trips ticket-level burn rate (1x) at the SLO boundary', () => {
    // 1x burn rate with SLO 0.95: slowFraction = 1 * 0.05 = 0.05
    const slowFraction = 0.05;
    const burnRate = computeBurnRate(slowFraction, 0.95);
    expect(burnRate).toBeCloseTo(1.0);
  });

  it('does not trip when slow fraction is within budget', () => {
    // 3% slow with 95% SLO => 0.03 / 0.05 = 0.6 (below 1.0 threshold)
    const burnRate = computeBurnRate(0.03, 0.95);
    expect(burnRate).toBeLessThan(1.0);
  });
});
