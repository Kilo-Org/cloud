import { NextResponse } from 'next/server';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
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

// During a backfill `remaining` holds every unbuilt hour, ~14k from the start
// date, which would make the log line and the response hundreds of kilobytes.
// It is in build order, so the first hours are the next ones to build.
const REMAINING_HOURS_LISTED = 10;

/**
 * Builds `usage_hourly`, the hourly usage rollup that replaces the Snowflake
 * usage analytics. Each run fills the settled hours since the backfill start
 * that are not built yet, so a failed run is retried by the next one.
 */
export async function GET(request: Request) {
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

  const summary = await buildUsageHourlyHours({
    db,
    now: new Date(),
    deadline: Date.now() + BUILD_BUDGET_MS,
  });

  const { remaining, ...rest } = summary;
  const reported = {
    ...rest,
    remaining: remaining.slice(0, REMAINING_HOURS_LISTED),
    remainingCount: remaining.length,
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
