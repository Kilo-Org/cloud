import { NextResponse } from 'next/server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import {
  IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_CLEANUP_BATCH_SIZE,
  IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_RETENTION_MS,
  IMPACT_ATTRIBUTION_TOUCH_CLEANUP_BATCH_SIZE,
  IMPACT_ATTRIBUTION_TOUCH_CLEANUP_GRACE_MS,
  cleanupExpiredImpactAdvocateRegistrationAttempts,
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
    const touchOutcome = await cleanupExpiredImpactAttributionTouches({ now });
    const registrationAttemptOutcome = await cleanupExpiredImpactAdvocateRegistrationAttempts({
      now,
    });
    const hasMore = touchOutcome.hasMore || registrationAttemptOutcome.hasMore;
    const timedOut = touchOutcome.timedOut || registrationAttemptOutcome.timedOut;

    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        deleted_impact_attribution_touches_count: touchOutcome.deletedCount,
        deleted_impact_advocate_registration_attempts_count:
          registrationAttemptOutcome.deletedCount,
        deleted_count: touchOutcome.deletedCount + registrationAttemptOutcome.deletedCount,
        batch_size: IMPACT_ATTRIBUTION_TOUCH_CLEANUP_BATCH_SIZE,
        batches_run: touchOutcome.batchesRun,
        registration_attempt_batch_size: IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_CLEANUP_BATCH_SIZE,
        registration_attempt_batches_run: registrationAttemptOutcome.batchesRun,
        has_more: hasMore,
        timed_out: timedOut,
      })
    );

    const cutoffDate = new Date(now.getTime() - IMPACT_ATTRIBUTION_TOUCH_CLEANUP_GRACE_MS);
    return NextResponse.json({
      deletedCount: touchOutcome.deletedCount,
      batchSize: IMPACT_ATTRIBUTION_TOUCH_CLEANUP_BATCH_SIZE,
      batchesRun: touchOutcome.batchesRun,
      deletedRegistrationAttemptsCount: registrationAttemptOutcome.deletedCount,
      registrationAttemptBatchSize: IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_CLEANUP_BATCH_SIZE,
      registrationAttemptBatchesRun: registrationAttemptOutcome.batchesRun,
      hasMore,
      timedOut,
      cutoffDate: cutoffDate.toISOString(),
      touchedAtCutoffDate: new Date(
        cutoffDate.getTime() - IMPACT_REFERRAL_TOUCH_VALIDITY_MS
      ).toISOString(),
      registrationAttemptCutoffDate: new Date(
        now.getTime() - IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_RETENTION_MS
      ).toISOString(),
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
