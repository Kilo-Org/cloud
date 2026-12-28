import 'server-only';
import { Cron } from 'croner';
import {
  MIN_CRON_INTERVAL_MS,
  validateCronExpression as validateCronExpressionWithFactory,
  enforcesMinimumInterval as enforcesMinimumIntervalWithFactory,
  isValidTimezone,
  type CronFactory,
} from '@kilocode/worker-utils/webhook-trigger-target';

export const createCron: CronFactory = (expression, options) => new Cron(expression, options);

export { MIN_CRON_INTERVAL_MS, isValidTimezone };

/**
 * Validate a cron expression. Returns { valid: true } or { valid: false, error: string }.
 */
export function validateCronExpression(
  expression: string
): { valid: true } | { valid: false; error: string } {
  return validateCronExpressionWithFactory(expression, createCron);
}

/**
 * Check that the minimum interval between consecutive runs is at least `minMs` milliseconds.
 * Default minimum is MIN_CRON_INTERVAL_MS (1 minute).
 */
export function enforcesMinimumInterval(
  expression: string,
  timezone: string,
  minMs: number = MIN_CRON_INTERVAL_MS
): boolean {
  return enforcesMinimumIntervalWithFactory(expression, timezone, createCron, minMs);
}
