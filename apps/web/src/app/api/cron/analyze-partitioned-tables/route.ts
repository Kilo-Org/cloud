import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  logExceptInTest,
  sentryLogger,
  warnExceptInTest,
} from '@kilocode/web-shared/lib/utils.server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { analyzePartitionedTables } from '@/lib/analyze-partitioned-tables';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';

export const maxDuration = 800;

// The last statement must end inside `maxDuration`, with room to commit, log and release the lock.
const ANALYZE_BUDGET_MS = 720_000;

// The TTL stays above `maxDuration`, so a run that is killed without releasing the lock still
// frees it.
const RUN_LOCK_NAME = 'analyze-partitioned-tables';
const RUN_LOCK_TTL_MS = 830_000;

const JOB_NAME = 'web.analyze_partitioned_tables';

/**
 * Keeps planner statistics of partitioned parent tables current, which autovacuum never
 * analyzes. See `@/lib/analyze-partitioned-tables`.
 */
export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  const authHeader = request.headers.get('authorization');
  if (!isCronAuthorizationValid(authHeader, cronSecret)) {
    sentryLogger(
      'cron',
      'warning'
    )(
      'SECURITY: Invalid analyze-partitioned-tables CRON authorization attempt: ' +
        (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
    );
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const run = createScheduledJobRun({
    jobName: JOB_NAME,
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const locked = await withCronRunLock(RUN_LOCK_NAME, RUN_LOCK_TTL_MS, () =>
      analyzePartitionedTables({
        db,
        deadline: run.startedAt + ANALYZE_BUDGET_MS,
        runDate: new Date(run.startedAt),
      })
    );
    if (locked.locked) {
      logExceptInTest(JSON.stringify({ type: 'analyze_partitioned_tables', skipped: 'locked' }));
      emitScheduledJobEvent(buildScheduledJobSuccessEvent(run, { skipped: 'locked' }));
      return NextResponse.json({ success: true, skipped: 'locked' });
    }

    const summary = locked.value;
    const skipped = (reason: 'not_monthly_run' | 'over_budget' | 'not_owner') =>
      summary.tables.filter(table => table.outcome === 'skipped' && table.reason === reason).length;
    const counts = {
      analyzed_count: summary.tables.filter(table => table.outcome === 'analyzed').length,
      failed_count: summary.tables.filter(table => table.outcome === 'failed').length,
      over_budget_count: skipped('over_budget'),
      not_monthly_run_count: skipped('not_monthly_run'),
      not_owner_count: skipped('not_owner'),
    };
    // A table left for lack of budget or ownership is a failure too: it stays without statistics.
    const success =
      counts.failed_count === 0 && counts.over_budget_count === 0 && counts.not_owner_count === 0;

    for (const table of summary.tables) {
      if (table.outcome !== 'failed') continue;
      captureException(new Error(`ANALYZE ${table.table} failed: ${table.error}`), {
        tags: { source: 'analyze-partitioned-tables', table: table.table, code: table.code },
      });
    }

    const log = success ? logExceptInTest : warnExceptInTest;
    log(JSON.stringify({ type: 'analyze_partitioned_tables', success, ...summary }));

    if (success) {
      emitScheduledJobEvent(buildScheduledJobSuccessEvent(run, counts));
    } else {
      emitScheduledJobEvent(
        buildScheduledJobFailureEvent({
          context: run,
          jobName: run.jobName,
          environment: run.environment,
          metadata: counts,
          error: new Error('Some partitioned tables were not analyzed'),
        })
      );
    }

    return NextResponse.json({ success, ...summary }, { status: success ? 200 : 500 });
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
