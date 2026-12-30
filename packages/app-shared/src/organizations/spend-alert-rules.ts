import { z } from 'zod';

/**
 * The spend-alert rule kinds, in the order the settings surfaces render them.
 * This is the only declaration of the vocabulary: dispatch validation, the web
 * router/settings/UI, and Drizzle column typing all derive from it.
 */
export const SPEND_ALERT_RULE_KINDS = ['threshold', 'anomaly'] as const;
export type SpendAlertRuleKind = (typeof SPEND_ALERT_RULE_KINDS)[number];
export const spendAlertRuleKindSchema = z.enum(SPEND_ALERT_RULE_KINDS);

/**
 * Rolling-window choices, in hours, in the order the settings surfaces render
 * them. This is the only declaration of the accepted windows.
 */
export const SPEND_ALERT_WINDOW_HOURS = [24, 168, 720] as const;
export type SpendAlertWindowHours = (typeof SPEND_ALERT_WINDOW_HOURS)[number];
export const spendAlertWindowHoursSchema = z.union([z.literal(24), z.literal(168), z.literal(720)]);

/** Inclusive USD threshold bounds accepted by the API. */
export const SPEND_ALERT_MIN_THRESHOLD_USD = 0.000_001;
export const SPEND_ALERT_MAX_THRESHOLD_USD = 1_000_000;

/** Inclusive spike-multiplier bounds in basis points (100 = 1x). */
export const SPEND_ALERT_MIN_MULTIPLIER_BASIS_POINTS = 100;
export const SPEND_ALERT_MAX_MULTIPLIER_BASIS_POINTS = 5_000;

/**
 * Stand-ins submitted for a rule kind the owner has switched off. The wire
 * requires a value for every kind whatever its `enabled` flag, so a switched-off
 * kind with no usable value submits the smallest value its schema accepts.
 */
export const SPEND_ALERT_DISABLED_THRESHOLD_USD = 1;
export const SPEND_ALERT_DISABLED_MULTIPLIER_BASIS_POINTS = SPEND_ALERT_MIN_MULTIPLIER_BASIS_POINTS;

function isWithinBounds(
  value: number | null | undefined,
  minimum: number,
  maximum: number
): value is number {
  return typeof value === 'number' && value >= minimum && value <= maximum;
}

/** Normalize a USD threshold against the inclusive bounds, else the disabled stand-in. */
export function normalizeSpendAlertThresholdUsd(value: number | null | undefined): number {
  return isWithinBounds(value, SPEND_ALERT_MIN_THRESHOLD_USD, SPEND_ALERT_MAX_THRESHOLD_USD)
    ? value
    : SPEND_ALERT_DISABLED_THRESHOLD_USD;
}

/** Normalize a multiplier in basis points against the inclusive bounds, else the disabled stand-in. */
export function normalizeSpendAlertMultiplierBasisPoints(value: number | null | undefined): number {
  return isWithinBounds(
    value,
    SPEND_ALERT_MIN_MULTIPLIER_BASIS_POINTS,
    SPEND_ALERT_MAX_MULTIPLIER_BASIS_POINTS
  )
    ? value
    : SPEND_ALERT_DISABLED_MULTIPLIER_BASIS_POINTS;
}
