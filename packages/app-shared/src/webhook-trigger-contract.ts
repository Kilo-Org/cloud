/**
 * Runtime-neutral validation contract for webhook trigger cron schedules and
 * creator-run webhook secrets, shared by the web app, mobile app, and
 * ingestion worker.
 *
 * Cron schedule creation is supplied by the caller so this module stays free
 * of third-party dependencies and works in browser, Node, and Worker runtimes.
 */

export const MIN_CRON_INTERVAL_MS = 60_000;
export const CRON_MINIMUM_INTERVAL_MESSAGE = 'Schedule interval must be at least 1 minute';

export const MIN_CREATOR_WEBHOOK_SECRET_LENGTH = 16;
export const CREATOR_WEBHOOK_SECRET_LENGTH_MESSAGE = `Webhook auth secret must be at least ${MIN_CREATOR_WEBHOOK_SECRET_LENGTH} characters when running as the creator`;

export type CronSchedule = {
  nextRun(after?: Date): Date | null;
};

export type CronScheduleFactory = (expression: string, timezone?: string) => CronSchedule;

export type CronValidationResult = { valid: true } | { valid: false; error: string };

export function validateCronExpression(
  expression: string,
  createSchedule: CronScheduleFactory
): CronValidationResult {
  try {
    createSchedule(expression);
    return { valid: true };
  } catch (e) {
    return { valid: false, error: e instanceof Error ? e.message : 'Invalid cron expression' };
  }
}

export function enforcesMinimumInterval(
  expression: string,
  timezone: string,
  createSchedule: CronScheduleFactory,
  minMs: number = MIN_CRON_INTERVAL_MS
): boolean {
  try {
    const job = createSchedule(expression, timezone);
    const first = job.nextRun();
    if (!first) return false;
    const second = job.nextRun(first);
    if (!second) return false;
    return second.getTime() - first.getTime() >= minMs;
  } catch {
    return false;
  }
}

export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Creator-run webhooks require a secret of at least 16 characters after
 * surrounding whitespace is trimmed.
 */
export function isCreatorWebhookSecretStrong(secret: string | null | undefined): boolean {
  return typeof secret === 'string' && secret.trim().length >= MIN_CREATOR_WEBHOOK_SECRET_LENGTH;
}
