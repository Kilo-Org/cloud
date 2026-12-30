import { db } from '@kilocode/web-shared/lib/drizzle';
import { captureException } from '@sentry/nextjs';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { backfillEstimate, createBackfillTelemetry } from '@/lib/usage-backfill-telemetry';
import { runUsageBackfill } from '@/lib/microdollar-usage-backfill';
import { RUN_BUDGET_MS } from '@/lib/usage-backfill-pacing';

// A late tick can be followed by an early one. Allow 40s for handoff within
// the 58s budget (including handoff wait), leaving 22s for in-flight work,
// ETA and response.
export const maxDuration = 120;
const RUN_LOCK_TTL_MS = (maxDuration + 10) * 1000;
const LOCK_WAIT_MS = 40_000;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  const telemetry = createBackfillTelemetry();
  try {
    let lockWaitMs: number | undefined;
    const run = await withCronRunLock(
      'microdollar-usage-backfill',
      RUN_LOCK_TTL_MS,
      () => {
        lockWaitMs = Date.now() - telemetry.started;
        const remainingBudgetMs = Math.max(0, RUN_BUDGET_MS - Math.max(0, lockWaitMs));
        return runUsageBackfill(db, telemetry, remainingBudgetMs);
      },
      { waitMs: LOCK_WAIT_MS }
    );
    const summary = run.locked ? { status: 'locked' } : run.value;
    const estimate =
      summary.status === 'budget' && 'scanned' in summary && typeof summary.scanned === 'number'
        ? await backfillEstimate(db, telemetry, summary.scanned, lockWaitMs)
        : {};
    telemetry.log('summary', {
      ...summary,
      ...estimate,
      lockWaitMs: lockWaitMs ?? Date.now() - telemetry.started,
      durationMs: Date.now() - telemetry.started,
    });
    return Response.json(summary);
  } catch (error) {
    // Never log the Drizzle error (SQL and bound values). A failed page rolls back its
    // checkpoint; retry on the next tick rather than hammering a contended dictionary.
    captureException(new Error('Usage v2 backfill failed'), {
      tags: telemetry.failure(error),
    });
    return Response.json({ status: 'failed' }, { status: 500 });
  }
}
