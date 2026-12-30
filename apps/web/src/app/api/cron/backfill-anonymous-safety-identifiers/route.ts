import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { anonymousSafetyIdentifierFullScanDayRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { backfillAnonymousSafetyIdentifiers } from '@/lib/backfills/anonymous-safety-identifiers';
import {
  FULL_SCAN_MARKER_TTL_SECONDS,
  getFullScanDay,
  isFullScanHour,
} from '@/lib/backfills/anonymous-safety-identifier-full-scan';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';

export const maxDuration = 180;

// Leave time for the final page to finish, and keep the lock past the function timeout.
const WORK_BUDGET_MS = (maxDuration - 30) * 1000;
const LOCK_TTL_MS = (maxDuration + 30) * 1000;

async function hasCompletedFullScanForDay(day: string): Promise<boolean> {
  try {
    const redis = await getRedisClient();
    return (await redis.get(anonymousSafetyIdentifierFullScanDayRedisKey(day))) !== null;
  } catch {
    // Fail safe to the bounded lookback scan rather than repeating the full historical scan.
    warnExceptInTest(
      JSON.stringify({
        type: 'anonymous_safety_identifier_full_scan_marker_unavailable',
        stage: 'read',
        day,
      })
    );
    return true;
  }
}

async function markFullScanCompletedForDay(day: string): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.set(anonymousSafetyIdentifierFullScanDayRedisKey(day), '1', {
      ex: FULL_SCAN_MARKER_TTL_SECONDS,
    });
  } catch {
    // The next scheduled tick retries the full scan when the marker cannot be persisted.
    warnExceptInTest(
      JSON.stringify({
        type: 'anonymous_safety_identifier_full_scan_marker_unavailable',
        stage: 'write',
        day,
      })
    );
  }
}

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  const run = createScheduledJobRun({
    jobName: 'web.backfill_anonymous_safety_identifiers',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });
  const fullScanDay = getFullScanDay(run.startedAt);
  try {
    const result = await withCronRunLock(
      'backfill-anonymous-safety-identifiers',
      LOCK_TTL_MS,
      async () => {
        const fullScan =
          isFullScanHour(run.startedAt) && !(await hasCompletedFullScanForDay(fullScanDay));
        const value = await backfillAnonymousSafetyIdentifiers(
          run.startedAt + WORK_BUDGET_MS,
          fullScan
        );
        if (fullScan && !value.remaining) {
          await markFullScanCompletedForDay(fullScanDay);
        }
        return value;
      }
    );
    const summary = result.locked ? { skipped: 'locked' } : result.value;
    emitScheduledJobEvent(buildScheduledJobSuccessEvent(run, summary));
    return Response.json(summary);
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    return Response.json({ error: 'Anonymous safety identifier backfill failed' }, { status: 500 });
  }
}
