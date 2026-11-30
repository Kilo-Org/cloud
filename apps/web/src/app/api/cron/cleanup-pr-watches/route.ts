import { NextResponse } from 'next/server';
import { CRON_SECRET } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { cleanupWatchPrData, watchPrRetentionDays } from '@/lib/cloud-agent/watch-pr-cleanup';

export const maxDuration = 300;

export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET', CRON_SECRET).catch(() => '');
  if (!cronSecret || request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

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
