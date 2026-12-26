import 'server-only';
import { NextResponse } from 'next/server';
import { asc, inArray, lt } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import {
  RETENTION_TIME_BUDGET_MS,
  batchTimeoutStatement,
  resolveBatchTimeouts,
  runRetentionBatches,
  type RetentionBatchResult,
} from '@/lib/retention-batch';

// About six months.
const RETENTION_DAYS = 183;
const BATCH_SIZE = 2_500;

/** An audit table pruned by age: its primary key and its indexed creation time. */
export type AuditLogRetentionTable = {
  table: PgTable;
  id: AnyPgColumn;
  createdAt: AnyPgColumn;
};

/**
 * Deletes one batch in its own transaction. Each statement, and each lock wait
 * (a row held by an account anonymization, for example), is cancelled by the
 * server after the batch timeout, which rolls the batch back.
 */
async function deleteExpiredBatch(
  { table, id, createdAt }: AuditLogRetentionTable,
  cutoffDate: string,
  remainingMs: number
): Promise<RetentionBatchResult> {
  const timeouts = resolveBatchTimeouts(remainingMs);
  return db.transaction(async tx => {
    await tx.execute(batchTimeoutStatement(timeouts));

    const expiredRows = await tx
      .select({ id })
      .from(table)
      .where(lt(createdAt, cutoffDate))
      .orderBy(asc(createdAt))
      .limit(BATCH_SIZE + 1);

    const batchIds = expiredRows.slice(0, BATCH_SIZE).map(row => row.id);
    const result = batchIds.length > 0 ? await tx.delete(table).where(inArray(id, batchIds)) : null;

    return { deletedCount: result?.rowCount ?? 0, hasMore: expiredRows.length > BATCH_SIZE };
  });
}

/**
 * Cron handler that deletes audit rows older than the retention window, batch
 * after batch until none are left or the time budget has passed. A batch that
 * hits its statement or lock timeout stops the run. `has_more` is
 * reported when the budget ran out, or a timeout stopped the run, with expired
 * rows left; `timed_out` says which. `deletedCountField` names the
 * table-specific count in the scheduled-job success event.
 */
export function auditLogRetentionCron(params: {
  jobName: string;
  deletedCountField: string;
  retentionDays?: number;
  source: AuditLogRetentionTable;
}): (request: Request) => Promise<Response> {
  return async function GET(request: Request) {
    const refusal = await cronAuthorizationRefusal(request);
    if (refusal) return refusal;

    const run = createScheduledJobRun({
      jobName: params.jobName,
      environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
    });

    try {
      const startedAt = Date.now();
      const retentionDays = params.retentionDays ?? RETENTION_DAYS;
      const cutoffDate = new Date(startedAt - retentionDays * 24 * 60 * 60 * 1_000).toISOString();
      const deadline = startedAt + RETENTION_TIME_BUDGET_MS;

      const { deletedCount, batchesRun, hasMore, timedOut } = await runRetentionBatches({
        deadline,
        runBatch: remainingMs => deleteExpiredBatch(params.source, cutoffDate, remainingMs),
      });

      emitScheduledJobEvent(
        buildScheduledJobSuccessEvent(run, {
          [params.deletedCountField]: deletedCount,
          deleted_count: deletedCount,
          batch_size: BATCH_SIZE,
          batches_run: batchesRun,
          has_more: hasMore,
          timed_out: timedOut,
        })
      );

      return NextResponse.json({
        deletedCount,
        batchSize: BATCH_SIZE,
        batchesRun,
        hasMore,
        timedOut,
        cutoffDate,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
      throw error;
    }
  };
}
