import { db } from '@kilocode/web-shared/lib/drizzle';
import { captureException } from '@sentry/nextjs';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { runUsageBackfill } from '@/lib/microdollar-usage-backfill';

export const maxDuration = 90;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  const started = Date.now();
  const type = 'microdollar_usage_backfill';
  try {
    const run = await withCronRunLock('microdollar-usage-backfill', 100_000, () =>
      runUsageBackfill(db)
    );
    const summary = run.locked ? { status: 'locked' } : run.value;
    if ('stop' in summary && typeof summary.stop === 'string') {
      captureException(new Error('Usage v2 backfill paused; manual resume required'), {
        tags: { reason: summary.stop },
      });
    }
    console.log(JSON.stringify({ type, ...summary, durationMs: Date.now() - started }));
    return Response.json(summary);
  } catch (error) {
    // Never log the Drizzle error (SQL and bound values). A failed page rolls back its
    // checkpoint; retry on the next tick rather than hammering a contended dictionary.
    const cause = error instanceof Error ? error.cause : null;
    const code =
      cause &&
      typeof cause === 'object' &&
      'code' in cause &&
      typeof cause.code === 'string' &&
      /^[A-Z0-9]{5}$/.test(cause.code)
        ? cause.code
        : null;
    console.error(
      JSON.stringify({ type, status: 'failed', code, durationMs: Date.now() - started })
    );
    return Response.json({ status: 'failed' }, { status: 500 });
  }
}
