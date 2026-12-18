import { sql } from 'drizzle-orm';
import { NextResponse } from 'next/server';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { buildUsageDailyDays } from '@/lib/usage-daily-rollup';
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
 * usage analytics. Each run fills missing hours and repairs late arrivals.
 * The remaining budget builds complete days and refreshes days whose hourly
 * totals have been replaced.
 */
export async function GET(request: Request) {
  const authHeader = request.headers.get('authorization');
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    if (refusal.status === 401) {
      sentryLogger(
        'cron',
        'warning'
      )(
        'SECURITY: Invalid usage-hourly-rollup CRON authorization attempt: ' +
          (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
      );
    }
    return refusal;
  }

  const run = await withCronRunLock(RUN_LOCK_NAME, RUN_LOCK_TTL_MS, async () => {
    const deadline = Date.now() + BUILD_BUDGET_MS;
    // Ingestion uses the primary's clock to identify late writes. A fast cron
    // clock must not close an hour while the writer still considers it current.
    const { rows } = await db.execute<{ now_ms: number }>(
      sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now_ms`
    );
    const hourly = await buildUsageHourlyHours({ db, now: new Date(rows[0].now_ms), deadline });
    // Days are built from complete hours, so they get what the hours left of the budget.
    const daily = await buildUsageDailyDays({ db, deadline });
    return { hourly, daily };
  });
  if (run.locked) {
    const skipped = { skipped: 'locked' };
    logExceptInTest(JSON.stringify({ type: 'usage_hourly_rollup', ...skipped }));
    return NextResponse.json({
      success: true,
      summary: skipped,
      timestamp: new Date().toISOString(),
    });
  }
  const { hourly: summary, daily } = run.value;

  const built = listed(summary.built);
  const failed = listed(summary.failed);
  const overBudget = listed(summary.overBudget);
  const remaining = listed(summary.remaining);
  const dailyBuilt = listed(daily.built);
  const dailyFailed = listed(daily.failed);
  const dailyRemaining = listed(daily.remaining);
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
    daily: {
      built: dailyBuilt.items,
      builtCount: dailyBuilt.count,
      failed: dailyFailed.items,
      failedCount: dailyFailed.count,
      remaining: dailyRemaining.items,
      remainingCount: dailyRemaining.count,
      stoppedBy: daily.stoppedBy,
      durationMs: daily.durationMs,
    },
  };

  // Console only: these logs are for investigating, not alerting. A daily
  // backlog left for the next run is expected while hours are still building,
  // so only failed days raise the level.
  const log =
    summary.failed.length > 0 ||
    summary.overBudget.length > 0 ||
    summary.stoppedBy ||
    daily.failed.length > 0
      ? warnExceptInTest
      : logExceptInTest;
  log(JSON.stringify({ type: 'usage_hourly_rollup', ...reported }));

  return NextResponse.json({
    success: true,
    summary: reported,
    timestamp: new Date().toISOString(),
  });
}
