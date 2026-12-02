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
import { cleanupWatchPrData, watchPrRetentionDays } from '@/lib/cloud-agent/watch-pr-cleanup';

export const maxDuration = 300;

export function GET(request: Request) {
  return runWebCron(
    request,
    'cleanup-pr-watches',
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
    jobName: 'web.cleanup_pr_watches',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const result = await cleanupWatchPrData();

    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        deleted_pr_watch_activity_count: result.deletedActivityCount,
        deleted_pr_watch_count: result.deletedWatchCount,
        retention_days: watchPrRetentionDays,
        cutoff: result.cutoff,
      })
    );

    return NextResponse.json({
      ...result,
      retentionDays: watchPrRetentionDays,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
