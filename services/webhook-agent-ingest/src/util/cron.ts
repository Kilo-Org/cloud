import { Cron } from 'croner';
import {
  computeNextCronTime as computeNextCronTimeWithFactory,
  type CronFactory,
} from '@kilocode/worker-utils/webhook-trigger-target';

export const createCron: CronFactory = (expression, options) => new Cron(expression, options);

export function computeNextCronTime(
  expression: string,
  timezone: string,
  after?: Date
): Date | null {
  return computeNextCronTimeWithFactory(expression, timezone, createCron, after);
}
