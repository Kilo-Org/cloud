import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { cleanupWatchPrData, watchPrRetentionDays } from '@/lib/cloud-agent/watch-pr-cleanup';

export const maxDuration = 300;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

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
        activity_batches_run: result.activityBatchesRun,
        watch_batches_run: result.watchBatchesRun,
        has_more: result.hasMore,
        timed_out: result.timedOut,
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
