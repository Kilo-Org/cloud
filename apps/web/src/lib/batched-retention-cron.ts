import { NextResponse } from 'next/server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
  type ScheduledJobMetadata,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { asc, inArray, lt } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';
import { db } from '@kilocode/web-shared/lib/drizzle';

const RETENTION_DAYS = 90;
const BATCH_SIZE = 2_500;
const MAX_BATCHES_PER_RUN = 10;

type BatchResult = {
  deletedCount: number;
  hasMore: boolean;
};

export type BatchedRetentionTarget = {
  table: PgTable;
  id: AnyPgColumn;
  createdAt: AnyPgColumn;
};

export type BatchedRetentionTargetResult = BatchResult & {
  batchesRun: number;
};

export type BatchedRetentionSummary = {
  deletedCount: number;
  hasMore: boolean;
  batchesRun: number;
  cutoffDate: string;
};

async function deleteExpiredBatch(
  { table, id, createdAt }: BatchedRetentionTarget,
  cutoffDate: string
): Promise<BatchResult> {
  const expiredRows = await db
    .select({ id })
    .from(table)
    .where(lt(createdAt, cutoffDate))
    .orderBy(asc(createdAt))
    .limit(BATCH_SIZE + 1);

  const batchIds = expiredRows.slice(0, BATCH_SIZE).map(row => row.id);
  const result = batchIds.length > 0 ? await db.delete(table).where(inArray(id, batchIds)) : null;

  return { deletedCount: result?.rowCount ?? 0, hasMore: expiredRows.length > BATCH_SIZE };
}

async function drainExpiredRows(
  target: BatchedRetentionTarget,
  cutoffDate: string
): Promise<BatchedRetentionTargetResult> {
  let deletedCount = 0;
  let hasMore = false;
  let batchesRun = 0;

  for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
    const result = await deleteExpiredBatch(target, cutoffDate);
    deletedCount += result.deletedCount;
    hasMore = result.hasMore;
    batchesRun++;

    if (!hasMore || result.deletedCount === 0) {
      break;
    }
  }

  return { deletedCount, hasMore, batchesRun };
}

export async function runBatchedRetentionCron(params: {
  jobName: string;
  targets: BatchedRetentionTarget[];
  buildEventFields: (
    results: BatchedRetentionTargetResult[],
    summary: BatchedRetentionSummary
  ) => ScheduledJobMetadata;
  buildResponseBody: (
    results: BatchedRetentionTargetResult[],
    summary: BatchedRetentionSummary
  ) => Record<string, unknown>;
}): Promise<Response> {
  const run = createScheduledJobRun({
    jobName: params.jobName,
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const cutoffDate = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1_000).toISOString();

    const results: BatchedRetentionTargetResult[] = [];
    for (const target of params.targets) {
      results.push(await drainExpiredRows(target, cutoffDate));
    }

    const deletedCount = results.reduce((sum, result) => sum + result.deletedCount, 0);
    const hasMore = results.some(result => result.hasMore);
    const batchesRun = results.reduce((sum, result) => sum + result.batchesRun, 0);
    const summary: BatchedRetentionSummary = { deletedCount, hasMore, batchesRun, cutoffDate };

    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        ...params.buildEventFields(results, summary),
        deleted_count: deletedCount,
        batch_size: BATCH_SIZE,
        batches_run: batchesRun,
        has_more: hasMore,
      })
    );

    return NextResponse.json({
      ...params.buildResponseBody(results, summary),
      deletedCount,
      batchSize: BATCH_SIZE,
      batchesRun,
      hasMore,
      cutoffDate,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
