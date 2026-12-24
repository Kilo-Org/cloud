import 'server-only';

import { and, asc, inArray, lt, sql } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';
import { cloud_agent_pr_watch_activity, cloud_agent_pr_watches } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getPostgresErrorCode } from '@/lib/db-errors';

export const watchPrRetentionDays = 30;

const ACTIVITY_BATCH_SIZE = 2_500;
// Deleting a parent watch cascades to its activity rows, so parent batches are
// deliberately smaller to keep each transaction's cascaded deletes bounded.
const WATCH_BATCH_SIZE = 500;
// The cron route allows 300 s. No batch starts after this budget, and each
// batch's statements are bounded by what is left of it.
const MAX_BATCHES_PER_RUN = 40;
const TIME_BUDGET_MS = 120_000;
// The least a batch's statements get, so a batch started just before the
// deadline still has a usable timeout.
const MIN_BATCH_TIMEOUT_MS = 1_000;
const MAX_STATEMENT_TIMEOUT_MS = 15_000;
const MAX_LOCK_TIMEOUT_MS = 5_000;
// lock_not_available (lock_timeout) and query_canceled (statement_timeout).
const BATCH_TIMEOUT_SQLSTATES: ReadonlySet<string> = new Set(['55P03', '57014']);

type CleanupSource = {
  key: 'activity' | 'watch';
  table: PgTable;
  id: AnyPgColumn;
  timestamp: AnyPgColumn;
  batchSize: number;
};

type BatchResult = {
  deletedCount: number;
  hasMore: boolean;
};

type SourceState = {
  source: CleanupSource;
  done: boolean;
};

const sources: readonly CleanupSource[] = [
  {
    key: 'activity',
    table: cloud_agent_pr_watch_activity,
    id: cloud_agent_pr_watch_activity.id,
    timestamp: cloud_agent_pr_watch_activity.created_at,
    batchSize: ACTIVITY_BATCH_SIZE,
  },
  {
    key: 'watch',
    table: cloud_agent_pr_watches,
    id: cloud_agent_pr_watches.id,
    timestamp: cloud_agent_pr_watches.updated_at,
    batchSize: WATCH_BATCH_SIZE,
  },
];

function clampTimeout(remainingMs: number, capMs: number) {
  return Math.max(MIN_BATCH_TIMEOUT_MS, Math.min(Math.floor(remainingMs), capMs));
}

/**
 * Deletes at most `source.batchSize` expired rows in their own transaction,
 * ordering by the indexed timestamp column and deleting by primary key. The
 * statement and lock timeouts are clamped to the remaining run budget so a
 * slow batch rolls back without exceeding the route duration.
 */
async function deleteExpiredBatch(
  source: CleanupSource,
  cutoffDate: string,
  remainingMs: number
): Promise<BatchResult> {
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
      .select({ id: source.id })
      .from(source.table)
      .where(lt(source.timestamp, cutoffDate))
      .orderBy(asc(source.timestamp))
      .limit(source.batchSize + 1);

    const batchIds = expiredRows.slice(0, source.batchSize).map(row => row.id);
    // Recheck the retention predicate on DELETE: updated_at is mutable, so a
    // row selected above can be refreshed by a webhook or watch mutation under
    // READ COMMITTED before this statement runs.
    const result =
      batchIds.length > 0
        ? await tx
            .delete(source.table)
            .where(and(inArray(source.id, batchIds), lt(source.timestamp, cutoffDate)))
        : null;

    return { deletedCount: result?.rowCount ?? 0, hasMore: expiredRows.length > source.batchSize };
  });
}

export async function cleanupWatchPrData(now = new Date()) {
  const cutoff = new Date(
    now.getTime() - watchPrRetentionDays * 24 * 60 * 60 * 1_000
  ).toISOString();
  const startedAt = Date.now();
  const deadline = startedAt + TIME_BUDGET_MS;

  let deletedActivityCount = 0;
  let deletedWatchCount = 0;
  let batchesRun = 0;
  let hasMore = false;
  let timedOut = false;
  let stoppedEarly = false;

  // Round-robin the sources so a persistent activity backlog cannot starve
  // watch cleanup of the shared batch and time budgets.
  const states: SourceState[] = sources.map(source => ({ source, done: false }));
  let remainingSources = states.length;
  let firstBatch = true;

  while (!stoppedEarly && remainingSources > 0) {
    for (const state of states) {
      if (state.done) continue;
      if (!firstBatch && (batchesRun >= MAX_BATCHES_PER_RUN || Date.now() >= deadline)) {
        hasMore = true;
        stoppedEarly = true;
        break;
      }
      firstBatch = false;

      const remainingMs = deadline - Date.now();
      let result: BatchResult;
      try {
        result = await deleteExpiredBatch(state.source, cutoff, remainingMs);
      } catch (error) {
        const code = getPostgresErrorCode(error);
        if (code === null || !BATCH_TIMEOUT_SQLSTATES.has(code)) throw error;
        // The batch rolled back, so the rows it selected are still there.
        batchesRun++;
        hasMore = true;
        timedOut = true;
        stoppedEarly = true;
        break;
      }

      if (state.source.key === 'activity') {
        deletedActivityCount += result.deletedCount;
      } else {
        deletedWatchCount += result.deletedCount;
      }
      batchesRun++;

      if (!result.hasMore) {
        state.done = true;
        remainingSources--;
      } else if (result.deletedCount === 0) {
        // The selected rows disappeared concurrently or were refreshed past
        // the cutoff. Stop retrying this source this run to avoid spinning,
        // but report that expired rows may remain for the next run.
        state.done = true;
        remainingSources--;
        hasMore = true;
      }

      if (!state.done && (batchesRun >= MAX_BATCHES_PER_RUN || Date.now() >= deadline)) {
        hasMore = true;
        stoppedEarly = true;
        break;
      }
    }
  }

  return {
    cutoff,
    deletedActivityCount,
    deletedWatchCount,
    batchesRun,
    hasMore,
    timedOut,
  };
}
