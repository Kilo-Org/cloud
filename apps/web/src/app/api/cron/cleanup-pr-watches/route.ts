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
    const timedOutWithoutDeletions =
      result.timedOut && result.deletedActivityCount + result.deletedWatchCount === 0;

    if (timedOutWithoutDeletions) {
      emitScheduledJobEvent(
        buildScheduledJobFailureEvent(
          run,
          new Error('cleanup_pr_watches_timed_out_without_deletions')
        )
      );
    } else {
      emitScheduledJobEvent(
        buildScheduledJobSuccessEvent(run, {
          deleted_pr_watch_activity_count: result.deletedActivityCount,
          deleted_pr_watch_count: result.deletedWatchCount,
          retention_days: watchPrRetentionDays,
          cutoff: result.cutoff,
          batches_run: result.batchesRun,
          has_more: result.hasMore,
          timed_out: result.timedOut,
        })
      );
    }

    return NextResponse.json(
      {
        ...result,
        retentionDays: watchPrRetentionDays,
        timestamp: new Date().toISOString(),
      },
      { status: timedOutWithoutDeletions ? 500 : 200 }
    );
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
