import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { backfillAnonymousSafetyIdentifiers } from '@/lib/backfills/anonymous-safety-identifiers';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';

export const maxDuration = 180;

// Leave time for the final page to finish, and keep the lock past the function timeout.
const WORK_BUDGET_MS = (maxDuration - 30) * 1000;
const LOCK_TTL_MS = (maxDuration + 30) * 1000;
// Runs in this hour check every IP. The query joins two large tables, so other runs skip it.
const FULL_SCAN_UTC_HOUR = 3;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  const run = createScheduledJobRun({
    jobName: 'web.backfill_anonymous_safety_identifiers',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });
  try {
    const result = await withCronRunLock('backfill-anonymous-safety-identifiers', LOCK_TTL_MS, () =>
      backfillAnonymousSafetyIdentifiers(
        run.startedAt + WORK_BUDGET_MS,
        new Date(run.startedAt).getUTCHours() === FULL_SCAN_UTC_HOUR
      )
    );
    const summary = result.locked ? { skipped: 'locked' } : result.value;
    emitScheduledJobEvent(buildScheduledJobSuccessEvent(run, summary));
    return Response.json(summary);
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    return Response.json({ error: 'Anonymous safety identifier backfill failed' }, { status: 500 });
  }
}
