import { and, count, isNotNull, isNull, not, sql } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db';
import { goneOrDeletingBlockedReasonSql } from '@kilocode/db/user-soft-delete';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { runUserBackfillBatch, type BackfillBatchResult } from '@/lib/backfills/batch';

export const blockedAtBackfillCandidates = and(
  isNotNull(kilocode_users.blocked_reason),
  isNull(kilocode_users.blocked_at),
  not(goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason))
);

export async function countMissingBlockedAt(): Promise<number> {
  const [result] = await readDb
    .select({ count: count() })
    .from(kilocode_users)
    .where(blockedAtBackfillCandidates);
  return result?.count ?? 0;
}

/** `onUpdated` receives the ids each committed batch changed. */
export async function backfillBlockedAtBatch(
  onUpdated?: (userIds: string[]) => Promise<void>,
  deadlineAt = Number.POSITIVE_INFINITY
): Promise<BackfillBatchResult> {
  return runUserBackfillBatch(
    blockedAtBackfillCandidates,
    {
      blocked_at: sql`${kilocode_users.updated_at}`,
      updated_at: sql`${kilocode_users.updated_at}`,
    },
    onUpdated,
    deadlineAt
  );
}
