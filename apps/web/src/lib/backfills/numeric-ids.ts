import { and, inArray, isNull, sql } from 'drizzle-orm';
import { kilocode_users, organizations } from '@kilocode/db';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { BACKFILL_BATCH_SIZE, type BackfillBatchResult } from '@/lib/backfills/batch';

/**
 * Batches until nothing is left or `deadlineAt` passes, rather than a fixed batch count, so each
 * run fills as much of a large table as its work budget allows. Candidates are locked with
 * `SKIP LOCKED`, so a batch never waits behind live traffic that holds a row, and `updated_at` is
 * kept so the backfill is not mistaken for a user or organization change.
 */
async function backfillUntilDeadline(params: {
  deadlineAt: number;
  runBatch: () => Promise<number>;
  hasRemaining: () => Promise<boolean>;
}): Promise<BackfillBatchResult> {
  let processed = 0;
  while (Date.now() < params.deadlineAt) {
    const updated = await params.runBatch();
    processed += updated;
    if (updated < BACKFILL_BATCH_SIZE) break;
  }
  return { processed, remaining: await params.hasRemaining() };
}

export async function backfillUserNumericIdBatch(params: {
  deadlineAt: number;
}): Promise<BackfillBatchResult> {
  const missing = isNull(kilocode_users.user_numeric_id);
  return backfillUntilDeadline({
    deadlineAt: params.deadlineAt,
    runBatch: async () => {
      const candidates = db
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(missing)
        .limit(BACKFILL_BATCH_SIZE)
        .for('update', { skipLocked: true });
      const updated = await db
        .update(kilocode_users)
        .set({
          user_numeric_id: sql`DEFAULT`,
          updated_at: sql`${kilocode_users.updated_at}`,
        })
        .where(and(inArray(kilocode_users.id, candidates), missing))
        .returning({ id: kilocode_users.id });
      return updated.length;
    },
    hasRemaining: async () =>
      (await db.select({ id: kilocode_users.id }).from(kilocode_users).where(missing).limit(1))
        .length > 0,
  });
}

export async function backfillOrganizationNumericIdBatch(params: {
  deadlineAt: number;
}): Promise<BackfillBatchResult> {
  const missing = isNull(organizations.organization_numeric_id);
  return backfillUntilDeadline({
    deadlineAt: params.deadlineAt,
    runBatch: async () => {
      const candidates = db
        .select({ id: organizations.id })
        .from(organizations)
        .where(missing)
        .limit(BACKFILL_BATCH_SIZE)
        .for('update', { skipLocked: true });
      const updated = await db
        .update(organizations)
        .set({
          organization_numeric_id: sql`DEFAULT`,
          updated_at: sql`${organizations.updated_at}`,
        })
        .where(and(inArray(organizations.id, candidates), missing))
        .returning({ id: organizations.id });
      return updated.length;
    },
    hasRemaining: async () =>
      (await db.select({ id: organizations.id }).from(organizations).where(missing).limit(1))
        .length > 0,
  });
}
