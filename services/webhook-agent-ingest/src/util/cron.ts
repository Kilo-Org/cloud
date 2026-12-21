import { Cron } from 'croner';
import {
  CRON_MINIMUM_INTERVAL_MESSAGE,
  MIN_CRON_INTERVAL_MS,
  enforcesMinimumInterval as enforcesMinimumIntervalContract,
  isValidTimezone,
  validateCronExpression as validateCronExpressionContract,
  type CronScheduleFactory,
} from '@kilocode/worker-utils/webhook-trigger-target';

const createCronSchedule: CronScheduleFactory = (expression, timezone) =>
  timezone ? new Cron(expression, { timezone }) : new Cron(expression);

/**
 * Compute the next occurrence of a cron expression strictly after `after`
 * (defaults to now). Passing the previously targeted occurrence as `after`
 * guarantees the result advances to the following occurrence even if this
 * is called before that previous occurrence's wall-clock time has passed
 * (e.g. an alarm that fired a few seconds early).
 */
export function computeNextCronTime(
  expression: string,
  timezone: string,
  after?: Date
): Date | null {
  try {
    const job = new Cron(expression, { timezone });
    return job.nextRun(after) ?? null;
  } catch {
    return null;
  }
}

export function validateCronExpression(
  expression: string
): { valid: true } | { valid: false; error: string } {
  return validateCronExpressionContract(expression, createCronSchedule);
}

export function enforcesMinimumInterval(
  expression: string,
  timezone: string,
  minMs: number = MIN_CRON_INTERVAL_MS
): boolean {
  return enforcesMinimumIntervalContract(expression, timezone, createCronSchedule, minMs);
}

export { CRON_MINIMUM_INTERVAL_MESSAGE, isValidTimezone };
