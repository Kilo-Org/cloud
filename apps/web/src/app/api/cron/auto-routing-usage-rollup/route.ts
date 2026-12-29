import {
  isScheduledAutoRoutingUsageBuildEnabled,
  isScheduledManualLabelUsageBuildEnabled,
} from '@kilocode/web-shared/lib/config.server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { buildScheduledAutoRoutingUsageHours } from '@/lib/auto-routing-usage-hourly-rollup';
import { buildScheduledManualRequestLabelUsageHours } from '@/lib/manual-request-label-usage-hourly-rollup';

export const maxDuration = 300;

const RUN_BUDGET_MS = 200_000;
const RUN_LOCK_TTL_MS = 330_000;

type ManualLabelsSummary = { pending: number; built: number; failed: string[] } | { error: string };

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  if (!isScheduledAutoRoutingUsageBuildEnabled()) {
    logExceptInTest(JSON.stringify({ type: 'routing_usage_rollup_run', skipped: 'disabled' }));
    return Response.json({ skipped: 'disabled' });
  }
  const result = await withCronRunLock('routing-usage-rollup', RUN_LOCK_TTL_MS, async () => {
    const now = new Date();
    const deadline = Date.now() + RUN_BUDGET_MS;
    const routing = await buildScheduledAutoRoutingUsageHours({ db, now, deadline });
    if (!isScheduledManualLabelUsageBuildEnabled()) return { routing, manualLabels: undefined };
    // Labelled manual hours get what the routing build left of the budget. A failure there
    // still reports the routing build.
    let manualLabels: ManualLabelsSummary;
    try {
      const labels = await buildScheduledManualRequestLabelUsageHours({ db, now, deadline });
      manualLabels = { pending: labels.pending, built: labels.built.length, failed: labels.failed };
    } catch (error) {
      errorExceptInTest(
        JSON.stringify({
          type: 'manual_label_usage_rollup_run_failed',
          postgresCode: getPostgresErrorCode(error),
        })
      );
      manualLabels = { error: 'Manual label usage rollup failed' };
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
    (manualLabels === undefined || ('failed' in manualLabels && manualLabels.failed.length === 0));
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
