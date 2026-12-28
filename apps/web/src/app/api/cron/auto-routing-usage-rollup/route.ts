import { isScheduledAutoRoutingUsageBuildEnabled } from '@kilocode/web-shared/lib/config.server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { buildScheduledAutoRoutingUsageHours } from '@/lib/auto-routing-usage-hourly-rollup';

export const maxDuration = 300;

const RUN_BUDGET_MS = 200_000;
const RUN_LOCK_TTL_MS = 330_000;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  if (!isScheduledAutoRoutingUsageBuildEnabled()) {
    logExceptInTest(JSON.stringify({ type: 'routing_usage_rollup_run', skipped: 'disabled' }));
    return Response.json({ skipped: 'disabled' });
  }
  const result = await withCronRunLock('routing-usage-rollup', RUN_LOCK_TTL_MS, () =>
    buildScheduledAutoRoutingUsageHours({
      db,
      now: new Date(),
      deadline: Date.now() + RUN_BUDGET_MS,
    })
  );
  if (result.locked) return Response.json({ skipped: 'locked' });
  const { built, failed, overBudget, deferred, remaining, mismatches, withoutTaskCoverage } =
    result.value;
  const success = failed.length === 0 && overBudget.length === 0;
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
    },
    { status: success ? 200 : 500 }
  );
}
