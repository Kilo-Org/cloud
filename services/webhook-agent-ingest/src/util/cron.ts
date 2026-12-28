import { Cron } from 'croner';
import {
  MIN_CRON_INTERVAL_MS,
  validateCronExpression as validateCronExpressionWithFactory,
  enforcesMinimumInterval as enforcesMinimumIntervalWithFactory,
  computeNextCronTime as computeNextCronTimeWithFactory,
  isValidTimezone,
  type CronFactory,
} from '@kilocode/worker-utils/webhook-trigger-target';

export const createCron: CronFactory = (expression, options) => new Cron(expression, options);

export { MIN_CRON_INTERVAL_MS, isValidTimezone };

export function computeNextCronTime(
  expression: string,
  timezone: string,
  after?: Date
): Date | null {
  return computeNextCronTimeWithFactory(expression, timezone, createCron, after);
}

export function validateCronExpression(
  expression: string
): { valid: true } | { valid: false; error: string } {
  return validateCronExpressionWithFactory(expression, createCron);
}

export function enforcesMinimumInterval(
  expression: string,
  timezone: string,
  minMs: number = MIN_CRON_INTERVAL_MS
): boolean {
  return enforcesMinimumIntervalWithFactory(expression, timezone, createCron, minMs);
}
