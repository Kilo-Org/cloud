import { captureException } from '@sentry/nextjs';
import { isScheduledAutoRoutingUsageBuildEnabled } from '@kilocode/web-shared/lib/config.server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { buildScheduledAutoRoutingUsageHours } from '@/lib/auto-routing-usage-hourly-rollup';
import { buildScheduledManualRequestLabelUsageHours } from '@/lib/manual-request-label-usage-hourly-rollup';

export const maxDuration = 300;

const RUN_BUDGET_MS = 200_000;
const RUN_LOCK_TTL_MS = 330_000;

type ManualLabelsSummary = { pending: number; built: number; failed: string[] } | { error: string };

export async function GET(request: Request) {
  try {
    const cronSecret = await readServerSecret('CRON_SECRET');
    if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
  } catch (error) {
    const name = error instanceof Error ? error.name : 'UnknownError';
    captureException(new Error(`auto-routing-usage-rollup could not read CRON_SECRET (${name})`));
    return Response.json({ error: 'Cron secret unavailable' }, { status: 500 });
  }
  if (!isScheduledAutoRoutingUsageBuildEnabled()) {
    logExceptInTest(JSON.stringify({ type: 'routing_usage_rollup_run', skipped: 'disabled' }));
    return Response.json({ skipped: 'disabled' });
  }
  const result = await withCronRunLock('routing-usage-rollup', RUN_LOCK_TTL_MS, async () => {
    const now = new Date();
    const deadline = Date.now() + RUN_BUDGET_MS;
    const routing = await buildScheduledAutoRoutingUsageHours({ db, now, deadline });
    // Labelled manual hours get what the routing build left of the budget. A failure there
    // still reports the routing build.
    let manualLabels: ManualLabelsSummary;
    try {
      const labels = await buildScheduledManualRequestLabelUsageHours({ db, now, deadline });
      manualLabels = { pending: labels.pending, built: labels.built.length, failed: labels.failed };
    } catch (error) {
      manualLabels = { error: error instanceof Error ? error.message : String(error) };
    }
    return { routing, manualLabels };
  });
  if (result.locked) return Response.json({ skipped: 'locked' });
  const { built, failed, overBudget, deferred, remaining, mismatches, withoutTaskCoverage } =
    result.value.routing;
  const { manualLabels } = result.value;
  const success =
    failed.length === 0 &&
    overBudget.length === 0 &&
    'failed' in manualLabels &&
    manualLabels.failed.length === 0;
  return Response.json(
    {
      success,
      built: built.length,
      failed,
      overBudget,
      deferred: deferred.length,
      remaining,
      mismatches: mismatches.length,
      hoursWithoutTaskCoverage: withoutTaskCoverage.length,
      manualLabels,
    },
    { status: success ? 200 : 500 }
  );
}
