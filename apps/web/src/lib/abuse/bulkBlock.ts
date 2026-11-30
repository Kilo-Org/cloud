import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db/schema';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { successResult, type CustomResult } from '@kilocode/web-shared/lib/maybe-result';
import { blockUsers } from '@/lib/user/block';

export type BulkBlockResponse = CustomResult<
  { updatedCount: number },
  { error: string; foundIds: string[] }
>;

/**
 * `onBlocked` receives the ids this call actually blocked, once the update has
 * committed, including when a concurrent block makes the call report failure.
 */
export async function bulkBlockUsers(
  kilo_user_emails_or_ids: string[],
  block_reason: string,
  blockedByKiloUserId: string,
  onBlocked?: (userIds: string[]) => Promise<void>
): Promise<BulkBlockResponse> {
  const reason = block_reason.trim();
  const idsOrEmails = [...new Set(kilo_user_emails_or_ids.map(id => id.trim()).filter(Boolean))];

  const existing = await db
    .select({
      id: kilocode_users.id,
      blocked_reason: kilocode_users.blocked_reason,
      google_user_email: kilocode_users.google_user_email,
    })
    .from(kilocode_users)
    .where(
      or(
        inArray(kilocode_users.id, idsOrEmails),
        inArray(kilocode_users.google_user_email, idsOrEmails)
      )
    );

  const existingSet = new Set(existing.flatMap(r => [r.id, r.google_user_email]));
  const missing = idsOrEmails.filter(id => !existingSet.has(id));
  const blocked = existing.filter(r => r.blocked_reason?.toString().trim()).map(r => r.id);
  const validButUncounted = existing.map(r => r.id).filter(id => !blocked.includes(id));
  const valid = validButUncounted.slice(0, 10_000);

  if (missing.length || blocked.length) {
    const error = [
      missing.length &&
        `${missing.length} users not found: ${missing.slice(0, 50).join(' ')}${missing.length > 50 ? ` …(+${missing.length - 50} more)` : ''}`,
      blocked.length &&
        `${blocked.length} users already blocked: ${blocked.slice(0, 50).join(' ')}${blocked.length > 50 ? ` …(+${blocked.length - 50} more)` : ''}`,
    ]
      .filter(Boolean)
      .join('; ');
    return { success: false, error, foundIds: valid };
  }

  const updatedIds = await blockUsers({
    where: inArray(kilocode_users.id, valid),
    reason,
    blockedByKiloUserId,
  });
  await onBlocked?.(updatedIds);

  // A short update count means some of the selected users were concurrently
  // blocked between the read and the guarded update. Surface that as a
  // retryable conflict so the caller can re-run and confirm their final state.
  const updated = new Set(updatedIds);
  const skipped = valid.filter(id => !updated.has(id));
  if (skipped.length > 0) {
    return {
      success: false,
      error: `${skipped.length} users were concurrently blocked during the operation and were skipped: ${skipped.slice(0, 50).join(' ')}${skipped.length > 50 ? ` …(+${skipped.length - 50} more)` : ''}`,
      foundIds: skipped,
    };
  }

  return successResult({ updatedCount: updatedIds.length });
}

export async function unblockBulkBlockedUsers(
  blocked_reason: string,
  date: string,
  blockedByKiloUserId: string | null
) {
  const blockedByCondition = blockedByKiloUserId
    ? eq(kilocode_users.blocked_by_kilo_user_id, blockedByKiloUserId)
    : isNull(kilocode_users.blocked_by_kilo_user_id);

  const rows = await db
    .update(kilocode_users)
    .set({
      blocked_reason: null,
      blocked_at: null,
      blocked_by_kilo_user_id: null,
    })
    .where(
      and(
        eq(kilocode_users.blocked_reason, blocked_reason.trim()),
        sql<boolean>`DATE(COALESCE(${kilocode_users.blocked_at}, ${kilocode_users.updated_at})) = ${date}`,
        blockedByCondition
      )
    )
    .returning({ id: kilocode_users.id });

  return { updatedCount: rows.length, unblockedUserIds: rows.map(row => row.id) };
}
