import 'server-only';
import { NextResponse } from 'next/server';
import { asc, inArray, lt } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
  type ScheduledJobMetadata,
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

/** A retention source that reports its deleted rows in the response body. */
export type AuditLogRetentionSource = AuditLogRetentionTable & {
  deletedCountField: string;
  responseCountField?: string;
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
 * after batch until none are left or the time budget has passed. `maxBatches`
 * caps batches per source per invocation; omitting it leaves the time budget as
 * the only batch limit. Reaching the cap while a batch still observes expired
 * rows reports `has_more: true`. A batch that hits its statement or lock timeout
 * stops the run. `has_more` is conservative: it is `true` after a timeout, an
 * exhausted time budget, a capped drain that observed more rows, or a source
 * skipped because an earlier source stopped, even when that skipped source may
 * have no expired rows. It is `false` only once every source's final batch
 * observes no remaining expired rows. `timed_out` says whether a timeout
 * stopped the run. `deletedCountField` names the table-specific count in the
 * scheduled-job success event.
 */
type AuditLogRetentionCronParams = {
  jobName: string;
  retentionDays?: number;
  maxBatches?: number;
} & (
  | {
      deletedCountField: string;
      source: AuditLogRetentionTable;
      sources?: never;
    }
  | {
      sources: AuditLogRetentionSource[];
      deletedCountField?: never;
      source?: never;
    }
);

export function auditLogRetentionCron(
  params: AuditLogRetentionCronParams
): (request: Request) => Promise<Response> {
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

      if (params.sources) {
        const sourceResults: Array<{
          source: AuditLogRetentionSource;
          deletedCount: number;
          hasMore: boolean;
        }> = [];
        let batchesRun = 0;
        let timedOut = false;
        let stopped = false;

        for (const source of params.sources) {
          if (stopped || Date.now() >= deadline) {
            stopped = true;
            sourceResults.push({ source, deletedCount: 0, hasMore: true });
            continue;
          }

          const outcome = await runRetentionBatches({
            deadline,
            maxBatches: params.maxBatches,
            runBatch: remainingMs => deleteExpiredBatch(source, cutoffDate, remainingMs),
          });
          batchesRun += outcome.batchesRun;
          timedOut ||= outcome.timedOut;
          sourceResults.push({
            source,
            deletedCount: outcome.deletedCount,
            hasMore: outcome.hasMore,
          });
          if (outcome.timedOut) stopped = true;
        }

        const deletedCount = sourceResults.reduce((sum, result) => sum + result.deletedCount, 0);
        const hasMore = sourceResults.some(result => result.hasMore);
        const eventFields: ScheduledJobMetadata = {
          deleted_count: deletedCount,
          batch_size: BATCH_SIZE,
          batches_run: batchesRun,
          has_more: hasMore,
          timed_out: timedOut,
        };
        const responseBody: Record<string, unknown> = {
          deletedCount,
          batchSize: BATCH_SIZE,
          batchesRun,
          hasMore,
          timedOut,
          cutoffDate,
          timestamp: new Date().toISOString(),
        };
        for (const result of sourceResults) {
          eventFields[result.source.deletedCountField] = result.deletedCount;
          if (result.source.responseCountField) {
            responseBody[result.source.responseCountField] = result.deletedCount;
          }
        }

        emitScheduledJobEvent(buildScheduledJobSuccessEvent(run, eventFields));
        return NextResponse.json(responseBody);
      }

      const { deletedCount, batchesRun, hasMore, timedOut } = await runRetentionBatches({
        deadline,
        maxBatches: params.maxBatches,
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
