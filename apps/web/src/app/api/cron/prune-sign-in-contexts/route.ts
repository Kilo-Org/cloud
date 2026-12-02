import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { pruneSignInContexts, SIGN_IN_CONTEXT_PRUNE_BATCH_SIZE } from '@/lib/auth/sign-in-context';

export const maxDuration = 300;

/**
 * Deletes sign-in contexts past retention and rows under an older digest key,
 * in bounded batches. A run that reaches its batch limit leaves the rest for
 * the next hourly run.
 */
export function GET(request: Request) {
  return runWebCron(
    request,
    'prune-sign-in-contexts',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return null;
    },
    executeScheduledJob
  );
}

async function executeScheduledJob() {
  const run = createScheduledJobRun({
    jobName: 'web.prune_sign_in_contexts',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const result = await pruneSignInContexts();

    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        deleted_count: result.expiredDeleted + result.otherKeyDeleted,
        deleted_expired_count: result.expiredDeleted,
        deleted_other_key_count: result.otherKeyDeleted,
        batch_size: SIGN_IN_CONTEXT_PRUNE_BATCH_SIZE,
        has_more: result.hasMore,
      })
    );

    return NextResponse.json({ ...result, timestamp: new Date().toISOString() });
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
