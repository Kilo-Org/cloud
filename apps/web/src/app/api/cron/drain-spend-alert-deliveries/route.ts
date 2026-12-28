import { NextResponse } from 'next/server';

import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  drainPendingSpendAlertDeliveries,
  pruneTerminalSpendAlertDeliveries,
  spendAlertDeliveryDeps,
} from '@/lib/spend-alerts/delivery';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

/**
 * Bounded per-run send fan-out. A crossing enqueues at most one row per channel
 * and rule, and the pending index orders the claim, so the limit bounds alerts
 * sent per run rather than scopes observed.
 */
const SPEND_ALERT_DELIVERY_LIMIT = 50;

export const maxDuration = 300;

/**
 * One spend-alert delivery tick: claim the due outbox rows and send them. This
 * runs on its own cron, independent of the sweep, so a slow or killed sweep
 * cannot stop deliveries and a backlog cannot delay the rollup.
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
        'SECURITY: Invalid drain-spend-alert-deliveries CRON authorization attempt: ' +
          (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
      );
    }
    return refusal;
  }

  const deliveries = await drainPendingSpendAlertDeliveries(db, spendAlertDeliveryDeps, {
    limit: SPEND_ALERT_DELIVERY_LIMIT,
  });

  let pruned = { sentPruned: 0, failedPruned: 0 };
  try {
    pruned = await pruneTerminalSpendAlertDeliveries(db);
  } catch (error) {
    sentryLogger('cron', 'error')('Spend alert delivery prune failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const summary = {
    claimed: deliveries.claimed,
    delivered: deliveries.delivered,
    failed: deliveries.failed.length,
    sentPruned: pruned.sentPruned,
    failedPruned: pruned.failedPruned,
  };

  sentryLogger('cron', 'info')('Spend alert delivery drain completed', summary);

  const hasFailures = summary.failed > 0;
  if (hasFailures) {
    sentryLogger('cron', 'error')('Spend alert delivery completed with partial failures', {
      failedCount: summary.failed,
      failures: deliveries.failed,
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
