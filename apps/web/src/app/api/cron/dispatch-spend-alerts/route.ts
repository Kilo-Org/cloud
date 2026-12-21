import { NextResponse } from 'next/server';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { createSpendAlertSweepStore, runSpendAlertSweep } from '@/lib/spend-alerts/sweep';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export const maxDuration = 300;

/**
 * Evaluate enabled accounts and re-arm rules that are still firing. Unconfigured
 * accounts read their spend on demand when they open settings.
 *
 * Delivery runs in its own cron (`drain-spend-alert-deliveries`) so a slow or
 * killed sweep cannot stop the outbox from draining that tick.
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
        'SECURITY: Invalid dispatch-spend-alerts CRON authorization attempt: ' +
          (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
      );
    }
    return refusal;
  }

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
