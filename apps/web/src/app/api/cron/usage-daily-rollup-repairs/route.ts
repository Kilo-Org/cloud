import { NextResponse } from 'next/server';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { processPendingDailyUsageRollupRepairs } from '@kilocode/web-shared/lib/ai-gateway/usage-daily-rollup-repairs';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

/**
 * Drains `microdollar_usage_daily_repairs` and rebuilds the affected
 * `microdollar_usage_daily` rows. Every billable usage row enqueues a repair
 * signal, and a claim coalesces all pending signals for one owner and UTC day,
 * so the limit bounds distinct owner-days rebuilt per run rather than requests.
 *
 * This ran inside the Cost Insights hourly sweep until that feature was retired.
 * The limit and hourly schedule match the previous behaviour.
 */
const DAILY_USAGE_ROLLUP_REPAIR_LIMIT = 20;

export const maxDuration = 300;

export function GET(request: Request) {
  return runWebCron(
    request,
    'usage-daily-rollup-repairs',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      const authHeader = request.headers.get('authorization');
      if (!isCronAuthorizationValid(authHeader, cronSecret)) {
        sentryLogger(
          'cron',
          'warning'
        )(
          'SECURITY: Invalid usage-daily-rollup-repairs CRON authorization attempt: ' +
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
  const summary = await processPendingDailyUsageRollupRepairs(db, {
    limit: DAILY_USAGE_ROLLUP_REPAIR_LIMIT,
  });
  sentryLogger('cron', 'info')('Usage daily rollup repairs completed', {
    claimedCount: summary.claimed,
    repairedCount: summary.repaired,
    failedCount: summary.failed.length,
  });

  const hasFailures = summary.failed.length > 0;
  if (hasFailures) {
    sentryLogger('cron', 'error')('Usage daily rollup repairs completed with partial failures', {
      failedCount: summary.failed.length,
    });
  }

  return NextResponse.json(
    {
      success: !hasFailures,
      partialFailure: hasFailures,
      summary,
      timestamp: new Date().toISOString(),
    },
    { status: hasFailures ? 500 : 200 }
  );
}
