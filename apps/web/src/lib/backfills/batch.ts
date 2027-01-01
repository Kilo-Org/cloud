import { and, inArray, type SQL } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { kilocode_users } from '@kilocode/db';
import { db } from '@kilocode/web-shared/lib/drizzle';

export const BACKFILL_BATCH_SIZE = 1000;
export const BACKFILL_BATCHES_PER_REQUEST = 50;

export type BackfillBatchResult = {
  processed: number;
  remaining: boolean;
};

/** `onUpdated` receives the ids each committed batch changed. */
export async function runUserBackfillBatch(
  candidates: SQL | undefined,
  updateSet: PgUpdateSetSource<typeof kilocode_users>,
  onUpdated?: (userIds: string[]) => Promise<void>,
  deadlineAt = Number.POSITIVE_INFINITY
): Promise<BackfillBatchResult> {
  let totalProcessed = 0;
  // A short select is the only reliable signal the candidate set is exhausted;
  // the update shrinks the set each batch by setting the backfilled column.
  let reachedEnd = false;

  for (let i = 0; i < BACKFILL_BATCHES_PER_REQUEST; i++) {
    if (Date.now() >= deadlineAt) break;

    const rows = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(candidates)
      .limit(BACKFILL_BATCH_SIZE);

    if (rows.length === 0) {
      reachedEnd = true;
      break;
    }

    if (Date.now() >= deadlineAt) break;

    const updated = await db
      .update(kilocode_users)
      .set(updateSet)
      .where(
        and(
          inArray(
            kilocode_users.id,
            rows.map(r => r.id)
          ),
          candidates
        )
      )
      .returning({ id: kilocode_users.id });

    totalProcessed += updated.length;
    await onUpdated?.(updated.map(r => r.id));

    if (rows.length < BACKFILL_BATCH_SIZE) {
      reachedEnd = true;
      break;
    }
  }

  return { processed: totalProcessed, remaining: !reachedEnd };
}
