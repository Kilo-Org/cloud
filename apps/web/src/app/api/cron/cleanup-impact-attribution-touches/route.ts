import { NextResponse } from 'next/server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import {
  IMPACT_ATTRIBUTION_TOUCH_CLEANUP_BATCH_SIZE,
  IMPACT_ATTRIBUTION_TOUCH_CLEANUP_GRACE_MS,
  cleanupExpiredImpactAttributionTouches,
} from '@/lib/impact/referral';
import { IMPACT_REFERRAL_TOUCH_VALIDITY_MS } from '@/lib/impact/referral-utils';

export const maxDuration = 300;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  const run = createScheduledJobRun({
    jobName: 'web.cleanup_impact_attribution_touches',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const now = new Date();
    const { deletedCount, batchesRun, hasMore, timedOut } =
      await cleanupExpiredImpactAttributionTouches({ now });

    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        deleted_impact_attribution_touches_count: deletedCount,
        deleted_count: deletedCount,
        batch_size: IMPACT_ATTRIBUTION_TOUCH_CLEANUP_BATCH_SIZE,
        batches_run: batchesRun,
        has_more: hasMore,
        timed_out: timedOut,
      })
    );

    return NextResponse.json({
      deletedCount,
      batchSize: IMPACT_ATTRIBUTION_TOUCH_CLEANUP_BATCH_SIZE,
      batchesRun,
      hasMore,
      timedOut,
      cutoffDate: now.toISOString(),
      touchedAtCutoffDate: new Date(
        now.getTime() -
          IMPACT_REFERRAL_TOUCH_VALIDITY_MS -
          IMPACT_ATTRIBUTION_TOUCH_CLEANUP_GRACE_MS
      ).toISOString(),
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
