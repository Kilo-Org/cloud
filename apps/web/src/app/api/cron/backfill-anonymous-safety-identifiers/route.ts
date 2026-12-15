import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { backfillAnonymousSafetyIdentifiers } from '@/lib/backfills/anonymous-safety-identifiers';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';

export const maxDuration = 120;

export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const run = createScheduledJobRun({
    jobName: 'web.backfill_anonymous_safety_identifiers',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });
  try {
    const result = await withCronRunLock('backfill-anonymous-safety-identifiers', 150_000, () =>
      backfillAnonymousSafetyIdentifiers(run.startedAt + 90_000)
    );
    const summary = result.locked ? { skipped: 'locked' } : result.value;
    emitScheduledJobEvent(buildScheduledJobSuccessEvent(run, summary));
    return Response.json(summary);
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    return Response.json({ error: 'Anonymous safety identifier backfill failed' }, { status: 500 });
  }
}
