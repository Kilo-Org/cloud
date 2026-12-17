import 'server-only';

import { and, asc, inArray, lt, sql } from 'drizzle-orm';
import { cloud_agent_pr_watch_activity, cloud_agent_pr_watches } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getPostgresErrorCode } from '@/lib/db-errors';

export const watchPrRetentionDays = 30;

export const DEFAULT_ACTIVITY_BATCH_SIZE = 1_000;
export const DEFAULT_WATCH_BATCH_SIZE = 250;
export const DEFAULT_MAX_BATCHES = 25;
export const DEFAULT_TIME_BUDGET_MS = 120_000;
export const DEFAULT_STATEMENT_TIMEOUT_MS = 15_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 2_000;

// The least a batch's statements get, so a batch started just before the
// deadline still has a usable timeout.
const MIN_BATCH_TIMEOUT_MS = 1;
// lock_not_available (lock_timeout) and query_canceled (statement_timeout).
const BATCH_TIMEOUT_SQLSTATES: ReadonlySet<string> = new Set(['55P03', '57014']);

export type WatchPrCleanupOptions = {
  activityBatchSize?: number;
  watchBatchSize?: number;
  maxBatches?: number;
  timeBudgetMs?: number;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
};

export type WatchPrCleanupResult = {
  cutoff: string;
  deletedActivityCount: number;
  deletedWatchCount: number;
  activityBatchesRun: number;
  watchBatchesRun: number;
  hasMore: boolean;
  timedOut: boolean;
};

type BatchTimeouts = {
  statementTimeoutMs: number;
  lockTimeoutMs: number;
};

type ActivityBatchResult = {
  deletedCount: number;
  hasMore: boolean;
};

type WatchBatchResult = {
  deletedActivityCount: number;
  deletedWatchCount: number;
  hasMore: boolean;
};

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

function batchTimeouts(
  deadline: number,
  statementTimeoutMs: number,
  lockTimeoutMs: number
): BatchTimeouts {
  const remainingMs = Math.max(MIN_BATCH_TIMEOUT_MS, Math.floor(deadline - Date.now()));
  return {
    statementTimeoutMs: Math.max(MIN_BATCH_TIMEOUT_MS, Math.min(statementTimeoutMs, remainingMs)),
    lockTimeoutMs: Math.max(MIN_BATCH_TIMEOUT_MS, Math.min(lockTimeoutMs, remainingMs)),
  };
}

function isBatchTimeoutError(error: unknown): boolean {
  const code = getPostgresErrorCode(error);
  return code !== null && BATCH_TIMEOUT_SQLSTATES.has(code);
}

/**
 * Deletes one batch of expired activity rows in its own transaction. Each
 * statement, and each lock wait, is cancelled by the server after the batch
 * timeout, which rolls the batch back.
 */
async function deleteActivityBatch(
  cutoff: string,
  batchSize: number,
  timeouts: BatchTimeouts
): Promise<ActivityBatchResult> {
  return db.transaction(async tx => {
    // PostgreSQL rejects a parameterized SET; the caller passes an integer.
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${timeouts.statementTimeoutMs}'`));
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${timeouts.lockTimeoutMs}'`));

    const expiredRows = await tx
      .select({ id: cloud_agent_pr_watch_activity.id })
      .from(cloud_agent_pr_watch_activity)
      .where(lt(cloud_agent_pr_watch_activity.created_at, cutoff))
      .orderBy(asc(cloud_agent_pr_watch_activity.created_at))
      .limit(batchSize + 1);

    const batchIds = expiredRows.slice(0, batchSize).map(row => row.id);
    const result =
      batchIds.length > 0
        ? await tx
            .delete(cloud_agent_pr_watch_activity)
            .where(inArray(cloud_agent_pr_watch_activity.id, batchIds))
        : null;

    return { deletedCount: result?.rowCount ?? 0, hasMore: expiredRows.length > batchSize };
  });
}

/**
 * Deletes one batch of expired watches in its own transaction, pre-draining
 * child activity rows in bounded chunks first so deleting the parent never
 * triggers an unbounded `ON DELETE CASCADE`.
 */
async function deleteWatchBatch(
  cutoff: string,
  watchBatchSize: number,
  activityBatchSize: number,
  timeouts: BatchTimeouts
): Promise<WatchBatchResult> {
  return db.transaction(async tx => {
    // PostgreSQL rejects a parameterized SET; the caller passes an integer.
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${timeouts.statementTimeoutMs}'`));
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${timeouts.lockTimeoutMs}'`));

    const candidateWatches = await tx
      .select({ id: cloud_agent_pr_watches.id })
      .from(cloud_agent_pr_watches)
      .where(lt(cloud_agent_pr_watches.updated_at, cutoff))
      .orderBy(asc(cloud_agent_pr_watches.updated_at))
      .limit(watchBatchSize + 1)
      // Lock selected rows so a concurrent webhook cannot revive a watch after
      // it is selected but before its activity and parent row are deleted.
      .for('update', { skipLocked: true });

    const watchIds = candidateWatches.slice(0, watchBatchSize).map(row => row.id);
    if (watchIds.length === 0) {
      return { deletedActivityCount: 0, deletedWatchCount: 0, hasMore: false };
    }

    const childActivity = await tx
      .select({ id: cloud_agent_pr_watch_activity.id })
      .from(cloud_agent_pr_watch_activity)
      .where(inArray(cloud_agent_pr_watch_activity.watch_id, watchIds))
      // No ORDER BY: all child rows are deleted regardless of order, and an
      // ORDER BY over IN (...) forces scanning and sorting every child row
      // instead of a bounded index scan that stops at LIMIT.
      .limit(activityBatchSize + 1);

    const childIds = childActivity.slice(0, activityBatchSize).map(row => row.id);
    const deletedChild =
      childIds.length > 0
        ? await tx
            .delete(cloud_agent_pr_watch_activity)
            .where(inArray(cloud_agent_pr_watch_activity.id, childIds))
        : null;
    const deletedActivityCount = deletedChild?.rowCount ?? 0;

    if (childActivity.length > activityBatchSize) {
      // More child rows remain for these watches; defer the parent delete to a
      // later bounded transaction so the cascade stays bounded.
      return {
        deletedActivityCount,
        deletedWatchCount: 0,
        hasMore: true,
      };
    }

    const deletedWatches = await tx
      .delete(cloud_agent_pr_watches)
      .where(
        and(
          inArray(cloud_agent_pr_watches.id, watchIds),
          lt(cloud_agent_pr_watches.updated_at, cutoff)
        )
      );

    return {
      deletedActivityCount,
      deletedWatchCount: deletedWatches.rowCount ?? 0,
      hasMore: candidateWatches.length > watchBatchSize,
    };
  });
}

export async function cleanupWatchPrData(
  now = new Date(),
  options: WatchPrCleanupOptions = {}
): Promise<WatchPrCleanupResult> {
  const activityBatchSize = positiveInteger(options.activityBatchSize, DEFAULT_ACTIVITY_BATCH_SIZE);
  const watchBatchSize = positiveInteger(options.watchBatchSize, DEFAULT_WATCH_BATCH_SIZE);
  const maxBatches = positiveInteger(options.maxBatches, DEFAULT_MAX_BATCHES);
  const timeBudgetMs = positiveInteger(options.timeBudgetMs, DEFAULT_TIME_BUDGET_MS);
  const statementTimeoutMs = positiveInteger(
    options.statementTimeoutMs,
    DEFAULT_STATEMENT_TIMEOUT_MS
  );
  const lockTimeoutMs = positiveInteger(options.lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS);

  const cutoff = new Date(
    now.getTime() - watchPrRetentionDays * 24 * 60 * 60 * 1_000
  ).toISOString();
  const deadline = Date.now() + timeBudgetMs;

  let deletedActivityCount = 0;
  let deletedWatchCount = 0;
  let activityBatchesRun = 0;
  let watchBatchesRun = 0;
  let totalBatches = 0;
  let hasMore = false;
  let timedOut = false;

  const nextTimeouts = () => batchTimeouts(deadline, statementTimeoutMs, lockTimeoutMs);

  let activityDrained = false;
  while (!activityDrained) {
    if (totalBatches >= maxBatches || Date.now() >= deadline) {
      hasMore = true;
      break;
    }

    try {
      const result = await deleteActivityBatch(cutoff, activityBatchSize, nextTimeouts());
      activityBatchesRun++;
      totalBatches++;
      deletedActivityCount += result.deletedCount;
      if (!result.hasMore) {
        activityDrained = true;
      } else {
        hasMore = true;
        if (result.deletedCount === 0) break;
      }
    } catch (error) {
      if (!isBatchTimeoutError(error)) throw error;
      activityBatchesRun++;
      totalBatches++;
      hasMore = true;
      timedOut = true;
      break;
    }
  }

  if (activityDrained) {
    hasMore = false;
    for (;;) {
      if (totalBatches >= maxBatches || Date.now() >= deadline) {
        hasMore = true;
        break;
      }

      try {
        const result = await deleteWatchBatch(
          cutoff,
          watchBatchSize,
          activityBatchSize,
          nextTimeouts()
        );
        watchBatchesRun++;
        totalBatches++;
        deletedActivityCount += result.deletedActivityCount;
        deletedWatchCount += result.deletedWatchCount;
        hasMore = result.hasMore;
        if (!result.hasMore) break;
        if (result.deletedActivityCount === 0 && result.deletedWatchCount === 0) break;
      } catch (error) {
        if (!isBatchTimeoutError(error)) throw error;
        watchBatchesRun++;
        totalBatches++;
        hasMore = true;
        timedOut = true;
        break;
      }
    }
  }

  return {
    cutoff,
    deletedActivityCount,
    deletedWatchCount,
    activityBatchesRun,
    watchBatchesRun,
    hasMore,
    timedOut,
  };
}
