import { captureException } from '@sentry/nextjs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { buildAutoRoutingUsageHours } from '@/lib/auto-routing-usage-hourly-rollup';

export const maxDuration = 300;

const RUN_BUDGET_MS = 200_000;
const RUN_LOCK_TTL_MS = 330_000;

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
  const result = await withCronRunLock('routing-usage-rollup', RUN_LOCK_TTL_MS, () =>
    buildAutoRoutingUsageHours({ db, now: new Date(), deadline: Date.now() + RUN_BUDGET_MS })
  );
  if (result.locked) return Response.json({ skipped: 'locked' });
  const { built, failed, overBudget, remaining, withoutTaskCoverage } = result.value;
  const success = failed.length === 0 && overBudget.length === 0;
  return Response.json(
    {
      success,
      built: built.length,
      failed,
      overBudget,
      remaining: remaining.length,
      hoursWithoutTaskCoverage: withoutTaskCoverage.length,
    },
    { status: success ? 200 : 500 }
  );
}
