import { NextResponse } from 'next/server';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { createSpendAlertSweepStore, runSpendAlertSweep } from '@/lib/spend-alerts/sweep';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export const maxDuration = 300;

/**
 * One spend-alert sweep tick: re-derive the hourly buckets for the usage delta
 * and decide those scopes (plus any rule still firing). The sweep never walks
 * the owner population, so an idle fleet costs a single empty range scan.
 *
 * Delivery runs in its own cron (`drain-spend-alert-deliveries`) so a slow or
 * killed sweep cannot stop the outbox from draining that tick.
 */
export function GET(request: Request) {
  return runWebCron(
    request,
    'dispatch-spend-alerts',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      const authHeader = request.headers.get('authorization');
      if (!isCronAuthorizationValid(authHeader, cronSecret)) {
        sentryLogger(
          'cron',
          'warning'
        )(
          'SECURITY: Invalid dispatch-spend-alerts CRON authorization attempt: ' +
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
  const sweep = await runSpendAlertSweep(
    db,
    { store: createSpendAlertSweepStore(db) },
    { now: new Date() }
  );

  const summary = {
    scopesTouched: sweep.candidateScopes,
    alertsFired: sweep.fired,
  };

  sentryLogger('cron', 'info')('Spend alert sweep completed', summary);

  return NextResponse.json({
    success: true,
    summary,
    timestamp: new Date().toISOString(),
  });
}
