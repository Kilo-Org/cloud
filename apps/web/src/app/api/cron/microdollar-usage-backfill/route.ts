import { db } from '@kilocode/web-shared/lib/drizzle';
import { captureException } from '@sentry/nextjs';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { backfillEstimate, createBackfillTelemetry } from '@/lib/usage-backfill-telemetry';
import { runUsageBackfill } from '@/lib/microdollar-usage-backfill';

// Allow 20s for a previous tick to finish, 50s for starting batches, and
// 20s for the final batch, health probes, ETA query and response.
export const maxDuration = 90;
const RUN_LOCK_TTL_MS = (maxDuration + 10) * 1000;
const LOCK_WAIT_MS = 20_000;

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
        return runUsageBackfill(db, telemetry);
      },
      { waitMs: LOCK_WAIT_MS }
    );
    const summary = run.locked ? { status: 'locked' } : run.value;
    const estimate =
      summary.status === 'budget' && 'scanned' in summary && typeof summary.scanned === 'number'
        ? await backfillEstimate(db, telemetry, summary.scanned)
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
