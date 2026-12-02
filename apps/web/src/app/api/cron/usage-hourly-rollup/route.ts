import { NextResponse } from 'next/server';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { buildUsageHourlyHours } from '@/lib/usage-hourly-rollup';
import {
  logExceptInTest,
  sentryLogger,
  warnExceptInTest,
} from '@kilocode/web-shared/lib/utils.server';

export const maxDuration = 300;

// Leaves room for the slice in progress (60s statement timeout) and the hour's
// write to finish inside `maxDuration`.
const BUILD_BUDGET_MS = 200_000;

// A run must not be joined by another, such as a manual trigger or a schedule
// shortened to speed up a backfill. The TTL stays above `maxDuration`, so a run
// that is killed without releasing the lock still frees it.
const RUN_LOCK_NAME = 'usage-hourly-rollup';
const RUN_LOCK_TTL_MS = 330_000;

// During a backfill `remaining` holds every unbuilt hour, ~14k from the start
// date, and a widespread failure fills `failed` or `overBudget` the same way,
// which would make the log line and the response hundreds of kilobytes. Each
// list is cut to its first entries, with the full count next to it. `remaining`
// is in build order, so its first hours are the next ones to build.
const LISTED_HOURS = 10;

function listed<T>(items: T[]): { items: T[]; count: number } {
  return { items: items.slice(0, LISTED_HOURS), count: items.length };
}

/**
 * Builds `usage_hourly`, the hourly usage rollup that replaces the Snowflake
 * usage analytics. Each run fills the settled hours since the backfill start
 * that are not built yet, so a failed run is retried by the next one.
 */
export function GET(request: Request) {
  return runWebCron(
    request,
    'usage-hourly-rollup',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      const authHeader = request.headers.get('authorization');
      if (!isCronAuthorizationValid(authHeader, cronSecret)) {
        sentryLogger(
          'cron',
          'warning'
        )(
          'SECURITY: Invalid usage-hourly-rollup CRON authorization attempt: ' +
            (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
        );
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return null;
    },
    executeScheduledJob
  );
}

async function executeScheduledJob() {
  const run = await withCronRunLock(RUN_LOCK_NAME, RUN_LOCK_TTL_MS, () =>
    buildUsageHourlyHours({
      db,
      now: new Date(),
      deadline: Date.now() + BUILD_BUDGET_MS,
    })
  );
  if (run.locked) {
    const skipped = { skipped: 'locked' };
    logExceptInTest(JSON.stringify({ type: 'usage_hourly_rollup', ...skipped }));
    return NextResponse.json({
      success: true,
      summary: skipped,
      timestamp: new Date().toISOString(),
    });
  }
  const summary = run.value;

  const built = listed(summary.built);
  const failed = listed(summary.failed);
  const overBudget = listed(summary.overBudget);
  const remaining = listed(summary.remaining);
  const reported = {
    built: built.items,
    builtCount: built.count,
    failed: failed.items,
    failedCount: failed.count,
    overBudget: overBudget.items,
    overBudgetCount: overBudget.count,
    remaining: remaining.items,
    remainingCount: remaining.count,
    stoppedBy: summary.stoppedBy,
    durationMs: summary.durationMs,
  };

  // Console only: these logs are for investigating, not alerting.
  const log =
    summary.failed.length > 0 || summary.overBudget.length > 0 || summary.stoppedBy
      ? warnExceptInTest
      : logExceptInTest;
  log(JSON.stringify({ type: 'usage_hourly_rollup', ...reported }));

  return NextResponse.json({
    success: true,
    summary: reported,
    timestamp: new Date().toISOString(),
  });
}
