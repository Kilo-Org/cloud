import { NextResponse } from 'next/server';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  pruneSpendAlertHourly,
  SPEND_ALERT_HOURLY_RETENTION_DAYS,
} from '@/lib/spend-alerts/retention';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export const maxDuration = 300;

/**
 * Daily retention prune for the spend-alert hourly rollup. Deletes buckets older
 * than the retention window in bounded batches, so one run cannot hold a long
 * lock on `spend_alert_hourly`.
 */
export function GET(request: Request) {
  return runWebCron(
    request,
    'prune-spend-alert-hourly',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      const authHeader = request.headers.get('authorization');
      if (!isCronAuthorizationValid(authHeader, cronSecret)) {
        sentryLogger(
          'cron',
          'warning'
        )(
          'SECURITY: Invalid prune-spend-alert-hourly CRON authorization attempt: ' +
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
  const { deleted } = await pruneSpendAlertHourly(db, { now: new Date() });

  const summary = {
    deleted,
    retentionDays: SPEND_ALERT_HOURLY_RETENTION_DAYS,
  };

  sentryLogger('cron', 'info')('Spend alert hourly retention prune completed', summary);

  return NextResponse.json({
    success: true,
    summary,
    timestamp: new Date().toISOString(),
  });
}
