import { db } from '@kilocode/web-shared/lib/drizzle';
import { captureException } from '@sentry/nextjs';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { backfillEstimate, createBackfillTelemetry } from '@/lib/usage-backfill-telemetry';
import { runUsageBackfill } from '@/lib/microdollar-usage-backfill';

// Allow concurrent index DDL to finish or hit the database's 120s statement timeout.
// Data copying still runs for at most its separate 50s start budget.
export const maxDuration = 180;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  const telemetry = createBackfillTelemetry();
  try {
    const run = await withCronRunLock('microdollar-usage-backfill', 190_000, () =>
      runUsageBackfill(db, telemetry)
    );
    const summary = run.locked ? { status: 'locked' } : run.value;
    if ('stop' in summary && summary.stop === 'index_timeout') {
      captureException(new Error('Usage v2 backfill index timed out; retry scheduled'), {
        tags: { reason: summary.stop },
      });
    }
    const estimate =
      summary.status === 'budget' && 'scanned' in summary && typeof summary.scanned === 'number'
        ? await backfillEstimate(db, telemetry, summary.scanned)
        : {};
    telemetry.log('summary', {
      ...summary,
      ...estimate,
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
