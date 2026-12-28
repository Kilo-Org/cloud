import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import {
  MAX_LOCK_TIMEOUT_MS,
  MAX_STATEMENT_TIMEOUT_MS,
  RETENTION_TIME_BUDGET_MS,
  batchTimeoutStatement,
  resolveBatchTimeouts,
  runRetentionBatches,
  type RetentionBatchResult,
} from '@/lib/retention-batch';
import { NextResponse } from 'next/server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { api_request_log_2 } from '@kilocode/db/schema';
import { asc, inArray, lt } from 'drizzle-orm';
import { deleteExpiredRequestLoggingOptIns } from '@kilocode/web-shared/lib/ai-gateway/request-logging-opt-ins';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';

export const maxDuration = 300;

const RETENTION_DAYS = 30;
const BATCH_SIZE = 2_500;
// Caps each hourly run at 100,000 rows (2.4M/day), above the ~1.34M/day
// expiration rate so the cleanup does not fall behind.
const MAX_BATCHES_PER_RUN = 40;

function getDaysAgo(days: number) {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date;
}

async function deleteExpiredBatch(
  cutoffDate: string,
  remainingMs: number
): Promise<RetentionBatchResult> {
  const timeouts = resolveBatchTimeouts(remainingMs, {
    maxStatementTimeoutMs: MAX_STATEMENT_TIMEOUT_MS,
    maxLockTimeoutMs: MAX_LOCK_TIMEOUT_MS,
  });
  return db.transaction(async tx => {
    await tx.execute(batchTimeoutStatement(timeouts));

    const expiredRows = await tx
      .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
      .from(api_request_log_2)
      .where(lt(api_request_log_2.created_at, cutoffDate))
      .orderBy(asc(api_request_log_2.created_at))
      .limit(BATCH_SIZE + 1);

    const batchRows = expiredRows.slice(0, BATCH_SIZE);
    const batchIds = batchRows.map(row => row.id);
    if (batchRows.length > 0) {
      // Delete bodies before rows so a storage failure rolls the batch back
      // and a later run retries instead of orphaning objects.
      await deleteApiRequestLogBlobs(batchRows.map(apiRequestLogBlobKey));
    }
    const result =
      batchIds.length > 0
        ? await tx.delete(api_request_log_2).where(inArray(api_request_log_2.id, batchIds))
        : null;

    return { deletedCount: result?.rowCount ?? 0, hasMore: expiredRows.length > BATCH_SIZE };
  });
}

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  const run = createScheduledJobRun({
    jobName: 'web.cleanup_api_request_log',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const startedAt = Date.now();
    const cutoffDate = getDaysAgo(RETENTION_DAYS).toISOString();
    const deadline = startedAt + RETENTION_TIME_BUDGET_MS;

    const {
      deletedCount: deletedApiRequestLogCount,
      batchesRun,
      hasMore,
      timedOut,
    } = await runRetentionBatches({
      deadline,
      maxBatches: MAX_BATCHES_PER_RUN,
      runBatch: remainingMs => deleteExpiredBatch(cutoffDate, remainingMs),
    });

    const deletedOptInCount = await deleteExpiredRequestLoggingOptIns();
    const timedOutWithoutDeletions = timedOut && deletedApiRequestLogCount === 0;
    if (timedOutWithoutDeletions) {
      emitScheduledJobEvent(
        buildScheduledJobFailureEvent(
          run,
          new Error('cleanup_api_request_log_timed_out_without_deletions')
        )
      );
    } else {
      emitScheduledJobEvent(
        buildScheduledJobSuccessEvent(run, {
          deleted_api_request_log_count: deletedApiRequestLogCount,
          deleted_request_logging_opt_in_count: deletedOptInCount,
          deleted_count: deletedApiRequestLogCount,
          batch_size: BATCH_SIZE,
          batches_run: batchesRun,
          has_more: hasMore,
          timed_out: timedOut,
        })
      );
    }

    return NextResponse.json(
      {
        deletedCount: deletedApiRequestLogCount,
        deletedOptInCount,
        batchSize: BATCH_SIZE,
        batchesRun,
        hasMore,
        timedOut,
        cutoffDate,
        timestamp: new Date().toISOString(),
      },
      { status: timedOutWithoutDeletions ? 500 : 200 }
    );
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
