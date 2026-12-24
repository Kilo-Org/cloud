import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { NextResponse } from 'next/server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { api_request_log_2 } from '@kilocode/db/schema';
import { asc, inArray, lt, sql } from 'drizzle-orm';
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
// The route allows 300 s. No batch starts after this budget, and each batch's
// statements are bounded by what is left of it.
const TIME_BUDGET_MS = 120_000;
// The least a batch's statements get, so a batch started just before the
// deadline still has a usable timeout.
const MIN_BATCH_TIMEOUT_MS = 1_000;
const MAX_STATEMENT_TIMEOUT_MS = 15_000;
const MAX_LOCK_TIMEOUT_MS = 5_000;
// lock_not_available (lock_timeout) and query_canceled (statement_timeout).
function isBatchTimeoutSqlState(code: string | null) {
  return code === '55P03' || code === '57014';
}

function getDaysAgo(days: number) {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date;
}

function clampTimeout(remainingMs: number, capMs: number) {
  return Math.max(MIN_BATCH_TIMEOUT_MS, Math.min(Math.floor(remainingMs), capMs));
}

type BatchResult = {
  deletedCount: number;
  hasMore: boolean;
};

async function deleteExpiredBatch(cutoffDate: string, remainingMs: number): Promise<BatchResult> {
  const statementTimeoutMs = clampTimeout(remainingMs, MAX_STATEMENT_TIMEOUT_MS);
  const lockTimeoutMs = clampTimeout(remainingMs, MAX_LOCK_TIMEOUT_MS);
  return db.transaction(async tx => {
    // PostgreSQL rejects a parameterized SET; the caller passes an integer.
    // Both settings go in one simple query so the batch pays a single round trip.
    await tx.execute(
      sql.raw(
        `SET LOCAL statement_timeout = '${statementTimeoutMs}'; SET LOCAL lock_timeout = '${lockTimeoutMs}'`
      )
    );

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
    const deadline = startedAt + TIME_BUDGET_MS;

    let deletedApiRequestLogCount = 0;
    let hasMore = false;
    let timedOut = false;
    let batchesRun = 0;

    for (;;) {
      let result: BatchResult;
      try {
        result = await deleteExpiredBatch(cutoffDate, deadline - Date.now());
      } catch (error) {
        if (!isBatchTimeoutSqlState(getPostgresErrorCode(error))) throw error;
        // The batch rolled back, so the rows it selected are still there.
        batchesRun++;
        hasMore = true;
        timedOut = true;
        break;
      }
      deletedApiRequestLogCount += result.deletedCount;
      batchesRun++;

      if (!result.hasMore || result.deletedCount === 0) break;
      if (batchesRun >= MAX_BATCHES_PER_RUN || Date.now() >= deadline) {
        hasMore = true;
        break;
      }
    }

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
