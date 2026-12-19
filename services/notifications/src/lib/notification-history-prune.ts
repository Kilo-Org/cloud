/**
 * Retention prune for `user_notification_history`.
 *
 * The history query only reads the retention window, and this job deletes what
 * fell out of it. Deletion runs in bounded id batches so one statement never
 * holds a long transaction over a large row set, and the cursor-based query
 * stays valid across a prune: a cursor carries `(created_at, id)` and the query
 * compares against those columns rather than an offset, so removing rows behind
 * the cursor cannot shift a page.
 */

import { user_notification_history } from '@kilocode/db/schema';
import type { WorkerDb } from '@kilocode/db/client';
import { NOTIFICATION_HISTORY_RETENTION_MS } from '@kilocode/notifications';
import { sql } from 'drizzle-orm';

/** The daily trigger that owns the prune; `wrangler.jsonc` declares it. */
export const NOTIFICATION_HISTORY_PRUNE_CRON = '41 3 * * *';

const PRUNE_BATCH_SIZE = 1000;
/**
 * Cap on batches per run. A first run against a long-ignored table could hold
 * millions of rows; the job finishes what it can and the next run continues,
 * rather than occupying the worker for an unbounded time.
 */
export const NOTIFICATION_HISTORY_PRUNE_MAX_BATCHES = 50;

export type NotificationHistoryPruneResult = { deleted: number; hasMore: boolean };

/**
 * Delete rows older than the retention window. `hasMore` reports that the batch
 * cap was hit with work left, so an operator sees an unfinished backlog.
 */
export async function pruneNotificationHistory(
  db: WorkerDb,
  now: number = Date.now()
): Promise<NotificationHistoryPruneResult> {
  const retentionMs = NOTIFICATION_HISTORY_RETENTION_MS;
  const cutoff = new Date(now - retentionMs).toISOString();

  let deleted = 0;
  for (let batch = 0; batch < NOTIFICATION_HISTORY_PRUNE_MAX_BATCHES; batch += 1) {
    // Select the oldest expired ids and delete those rows through a join in one
    // statement. The bounded relation keeps the delete on the created_at index
    // instead of an unindexable IN (SELECT ... LIMIT), and returning both counts
    // lets the loop keep draining when a concurrent delete removes some rows
    // that were selected for this batch.
    const result = await db.execute<{ selected: number; removed: number }>(sql`
      WITH batch AS MATERIALIZED (
        SELECT id
        FROM ${user_notification_history}
        WHERE ${user_notification_history.created_at} < ${cutoff}
        ORDER BY ${user_notification_history.created_at}, ${user_notification_history.id}
        LIMIT ${PRUNE_BATCH_SIZE}
      ),
      removed AS (
        DELETE FROM ${user_notification_history} AS history
        USING batch
        WHERE history.id = batch.id
        RETURNING history.id
      )
      SELECT
        (SELECT count(*)::int FROM batch) AS selected,
        (SELECT count(*)::int FROM removed) AS removed
    `);
    const { selected, removed } = result.rows[0];
    deleted += removed;

    if (selected < PRUNE_BATCH_SIZE) {
      return { deleted, hasMore: false };
    }
  }

  return { deleted, hasMore: true };
}
