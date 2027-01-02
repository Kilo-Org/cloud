import { and, count, isNotNull, isNull, sql } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { runUserBackfillBatch, type BackfillBatchResult } from '@/lib/backfills/batch';

/**
 * Users who are blocked but have never had an `api_token_pepper` set. Their
 * existing API/device tokens carry a null pepper, which the pepper check
 * treats as "no revocation" — so those tokens stay valid even though the user
 * is blocked. Assigning a pepper invalidates them.
 *
 * Users with a non-null pepper are excluded: a non-null value only ever comes
 * from a prior rotation (block, admin reset, or soft delete), which already
 * invalidated their earlier tokens. Soft-deleted users therefore fall out here
 * too, since `softDeleteUser` already rotates the pepper.
 */
export const blockedUserPepperBackfillCandidates = and(
  isNotNull(kilocode_users.blocked_reason),
  isNull(kilocode_users.api_token_pepper)
);

export async function countMissingBlockedUserPeppers(): Promise<number> {
  const [result] = await readDb
    .select({ count: count() })
    .from(kilocode_users)
    .where(blockedUserPepperBackfillCandidates);
  return result?.count ?? 0;
}

/** `onUpdated` receives the ids each committed batch changed. */
export async function backfillBlockedUserPepperBatch(
  onUpdated?: (userIds: string[]) => Promise<void>,
  deadlineAt = Number.POSITIVE_INFINITY
): Promise<BackfillBatchResult> {
  return runUserBackfillBatch(
    blockedUserPepperBackfillCandidates,
    {
      // Per-row rotation so each user gets a distinct pepper.
      api_token_pepper: sql`gen_random_uuid()::text`,
      // Preserve updated_at while blocked_at is still unknown so a concurrent
      // blocked-at backfill can still estimate it from the original timestamp.
      updated_at: sql`CASE WHEN ${kilocode_users.blocked_at} IS NULL THEN ${kilocode_users.updated_at} ELSE now() END`,
    },
    onUpdated,
    deadlineAt
  );
}
