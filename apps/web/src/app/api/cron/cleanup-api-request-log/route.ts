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
import { and, asc, eq, lt, or } from 'drizzle-orm';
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
// Caps storage work for one batch so a slow R2 request cannot consume the
// whole run budget.
const MAX_STORAGE_DELETE_TIMEOUT_MS = 30_000;

function getDaysAgo(days: number) {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date;
}

async function deleteRequestLogBlobs(keys: string[], timeoutMs: number): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error('cleanup_api_request_log_storage_timeout'));
  }, timeoutMs);
  const deletion = deleteApiRequestLogBlobs(keys, { signal: controller.signal });
  // Preserve the deletion outcome if the deadline wins the race first.
  void deletion.catch(() => undefined);
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = () => reject(controller.signal.reason);
    if (controller.signal.aborted) {
      onAbort();
      return;
    }
    controller.signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    await Promise.race([deletion, aborted]);
  } finally {
    clearTimeout(timer);
  }
}

async function deleteExpiredBatch(
  cutoffDate: string,
  remainingMs: number
): Promise<RetentionBatchResult> {
  const batchStartedAt = Date.now();
  const batchDeadline = batchStartedAt + remainingMs;
  const timeouts = resolveBatchTimeouts(remainingMs, {
    maxStatementTimeoutMs: MAX_STATEMENT_TIMEOUT_MS,
    maxLockTimeoutMs: MAX_LOCK_TIMEOUT_MS,
  });

  // Keep the selection transaction short: storage work happens after it
  // commits, so PostgreSQL timeouts cannot be outlived by R2 waits.
  const expiredRows = await db.transaction(async tx => {
    await tx.execute(batchTimeoutStatement(timeouts));

    return tx
      .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
      .from(api_request_log_2)
      .where(lt(api_request_log_2.created_at, cutoffDate))
      .orderBy(asc(api_request_log_2.created_at))
      .limit(BATCH_SIZE + 1);
  });

  const batchRows = expiredRows.slice(0, BATCH_SIZE);
  if (batchRows.length === 0) {
    return { deletedCount: 0, hasMore: expiredRows.length > BATCH_SIZE };
  }

  const storageNow = Date.now();
  const storageRemainingMs = batchDeadline - storageNow;
  if (storageRemainingMs < 0 || (storageRemainingMs === 0 && storageNow > batchStartedAt)) {
    throw new Error('cleanup_api_request_log_time_budget_exhausted');
  }
  // Delete bodies before rows so a storage failure leaves the rows for a
  // later retry instead of orphaning objects.
  await deleteRequestLogBlobs(
    batchRows.map(apiRequestLogBlobKey),
    Math.min(MAX_STORAGE_DELETE_TIMEOUT_MS, Math.max(1, storageRemainingMs))
  );

  const deleteNow = Date.now();
  const deleteRemainingMs = batchDeadline - deleteNow;
  if (deleteRemainingMs < 0 || (deleteRemainingMs === 0 && deleteNow > batchStartedAt)) {
    throw new Error('cleanup_api_request_log_time_budget_exhausted');
  }
  const deleteTimeouts = resolveBatchTimeouts(deleteRemainingMs, {
    maxStatementTimeoutMs: MAX_STATEMENT_TIMEOUT_MS,
    maxLockTimeoutMs: MAX_LOCK_TIMEOUT_MS,
  });
  const result = await db.transaction(async tx => {
    await tx.execute(batchTimeoutStatement(deleteTimeouts));

    return tx
      .delete(api_request_log_2)
      .where(
        or(
          ...batchRows.map(row =>
            and(eq(api_request_log_2.id, row.id), eq(api_request_log_2.created_at, row.created_at))
          )
        )
      );
  });

  return { deletedCount: result?.rowCount ?? 0, hasMore: expiredRows.length > BATCH_SIZE };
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
