import { describe, expect, it } from 'vitest';

import {
  SPEND_ALERT_DISABLED_MULTIPLIER_BASIS_POINTS,
  SPEND_ALERT_DISABLED_THRESHOLD_USD,
  SPEND_ALERT_MAX_MULTIPLIER_BASIS_POINTS,
  SPEND_ALERT_MAX_THRESHOLD_USD,
  SPEND_ALERT_MIN_MULTIPLIER_BASIS_POINTS,
  SPEND_ALERT_MIN_THRESHOLD_USD,
  SPEND_ALERT_RULE_KINDS,
  SPEND_ALERT_WINDOW_HOURS,
  normalizeSpendAlertMultiplierBasisPoints,
  normalizeSpendAlertThresholdUsd,
  spendAlertRuleKindSchema,
  spendAlertWindowHoursSchema,
} from './spend-alert-rules';

describe('spend alert rule kinds', () => {
  it('keeps the shared schema and display order aligned', () => {
    expect(SPEND_ALERT_RULE_KINDS).toEqual(['threshold', 'anomaly']);
    for (const kind of SPEND_ALERT_RULE_KINDS) {
      expect(spendAlertRuleKindSchema.safeParse(kind).success).toBe(true);
    }
    expect(spendAlertRuleKindSchema.safeParse('budget').success).toBe(false);
  });
});

describe('spend alert validation bounds', () => {
  it('declares the accepted rolling windows once and accepts exactly those', () => {
    expect(SPEND_ALERT_WINDOW_HOURS).toEqual([24, 168, 720]);
    for (const hours of SPEND_ALERT_WINDOW_HOURS) {
      expect(spendAlertWindowHoursSchema.safeParse(hours).success).toBe(true);
    }
    for (const hours of [0, 48, 999]) {
      expect(spendAlertWindowHoursSchema.safeParse(hours).success).toBe(false);
    }
  });

  it('pins the inclusive USD and multiplier bounds', () => {
    expect(SPEND_ALERT_MIN_THRESHOLD_USD).toBe(0.000_001);
    expect(SPEND_ALERT_MAX_THRESHOLD_USD).toBe(1_000_000);
    expect(SPEND_ALERT_MIN_MULTIPLIER_BASIS_POINTS).toBe(100);
    expect(SPEND_ALERT_MAX_MULTIPLIER_BASIS_POINTS).toBe(5_000);
    expect(SPEND_ALERT_DISABLED_THRESHOLD_USD).toBe(1);
    expect(SPEND_ALERT_DISABLED_MULTIPLIER_BASIS_POINTS).toBe(100);
  });
});

describe('spend alert stored-value normalization', () => {
  it('preserves valid thresholds and falls back to the disabled stand-in otherwise', () => {
    expect(normalizeSpendAlertThresholdUsd(SPEND_ALERT_MIN_THRESHOLD_USD)).toBe(
      SPEND_ALERT_MIN_THRESHOLD_USD
    );
    expect(normalizeSpendAlertThresholdUsd(25)).toBe(25);
    expect(normalizeSpendAlertThresholdUsd(SPEND_ALERT_MAX_THRESHOLD_USD)).toBe(
      SPEND_ALERT_MAX_THRESHOLD_USD
    );
    for (const value of [null, undefined, 0, -1, 0.000_000_1, SPEND_ALERT_MAX_THRESHOLD_USD + 1]) {
      expect(normalizeSpendAlertThresholdUsd(value)).toBe(SPEND_ALERT_DISABLED_THRESHOLD_USD);
    }
  });

  it('preserves valid multipliers and falls back to the disabled stand-in otherwise', () => {
    expect(normalizeSpendAlertMultiplierBasisPoints(SPEND_ALERT_MIN_MULTIPLIER_BASIS_POINTS)).toBe(
      SPEND_ALERT_MIN_MULTIPLIER_BASIS_POINTS
    );
    expect(normalizeSpendAlertMultiplierBasisPoints(300)).toBe(300);
    expect(normalizeSpendAlertMultiplierBasisPoints(SPEND_ALERT_MAX_MULTIPLIER_BASIS_POINTS)).toBe(
      SPEND_ALERT_MAX_MULTIPLIER_BASIS_POINTS
    );
    for (const value of [null, undefined, 0, 99, SPEND_ALERT_MAX_MULTIPLIER_BASIS_POINTS + 1]) {
      expect(normalizeSpendAlertMultiplierBasisPoints(value)).toBe(
        SPEND_ALERT_DISABLED_MULTIPLIER_BASIS_POINTS
      );
    }
  });
});
