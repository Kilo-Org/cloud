import { Cron } from 'croner';
import {
  CRON_MINIMUM_INTERVAL_MESSAGE,
  MIN_CRON_INTERVAL_MS,
  enforcesMinimumInterval as enforcesMinimumIntervalContract,
  isValidTimezone,
  validateCronExpression as validateCronExpressionContract,
  type CronScheduleFactory,
} from '@kilocode/app-shared/utils';

const createCronSchedule: CronScheduleFactory = (expression, timezone) =>
  timezone ? new Cron(expression, { timezone }) : new Cron(expression);

/**
 * Validate a cron expression. Returns { valid: true } or { valid: false, error: string }.
 */
export function validateCronExpression(
  expression: string
): { valid: true } | { valid: false; error: string } {
  return validateCronExpressionContract(expression, createCronSchedule);
}

/**
 * Check that the minimum interval between consecutive runs is at least `minMs` milliseconds.
 * Default minimum is 60000ms (1 minute).
 */
export function enforcesMinimumInterval(
  expression: string,
  timezone: string,
  minMs: number = MIN_CRON_INTERVAL_MS
): boolean {
  return enforcesMinimumIntervalContract(expression, timezone, createCronSchedule, minMs);
}

export { CRON_MINIMUM_INTERVAL_MESSAGE, isValidTimezone };
