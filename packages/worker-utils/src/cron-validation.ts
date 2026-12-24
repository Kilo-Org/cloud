/**
 * Runtime-neutral cron validation helpers.
 *
 * Cron parsing is supplied through a `CronFactory` so this module stays free of
 * a runtime-specific dependency and can be used unchanged by the Next.js
 * server, the browser client, and Cloudflare Workers.
 */

export const MIN_CRON_INTERVAL_MS = 60_000;

export type CronJob = {
  nextRun(after?: Date): Date | null;
};

export type CronFactory = (expression: string, options?: { timezone?: string }) => CronJob;

/**
 * Validate a cron expression. Returns { valid: true } or { valid: false, error: string }.
 */
export function validateCronExpression(
  expression: string,
  createCron: CronFactory
): { valid: true } | { valid: false; error: string } {
  try {
    createCron(expression);
    return { valid: true };
  } catch (e) {
    return { valid: false, error: e instanceof Error ? e.message : 'Invalid cron expression' };
  }
}

/**
 * Check that the minimum interval between consecutive runs is at least `minMs` milliseconds.
 * Default minimum is MIN_CRON_INTERVAL_MS (1 minute).
 *
 * The first two runs alone cannot prove this for an expression with a seconds field: `0,1 0 * * * *`
 * runs twice in one second and then waits an hour. So a minimum of a minute or more also requires
 * one fixed second.
 */
export function enforcesMinimumInterval(
  expression: string,
  timezone: string,
  createCron: CronFactory,
  minMs: number = MIN_CRON_INTERVAL_MS
): boolean {
  const fields = expression.trim().split(/\s+/);
  if (minMs >= 60_000 && fields.length >= 6 && !/^\d+$/.test(fields[0] ?? '')) return false;
  try {
    const job = createCron(expression, { timezone });
    const first = job.nextRun();
    if (!first) return false;
    const second = job.nextRun(first);
    if (!second) return false;
    return second.getTime() - first.getTime() >= minMs;
  } catch {
    return false;
  }
}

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
  createCron: CronFactory,
  after?: Date
): Date | null {
  try {
    const job = createCron(expression, { timezone });
    return job.nextRun(after) ?? null;
  } catch {
    return null;
  }
}

/**
 * Check if a string is a valid IANA timezone identifier.
 */
export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
