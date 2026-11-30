import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db/schema';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { successResult, type CustomResult } from '@kilocode/web-shared/lib/maybe-result';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { ACCOUNT_BLOCK_BATCH_SIZE, blockUsers } from '@/lib/user/block';

export type BulkBlockResponse = CustomResult<
  { updatedCount: number },
  {
    error: string;
    foundIds: string[];
    batchFailure?: {
      code: 'batch_write_failed' | 'batch_outcome_unknown';
      committedCount: number;
    };
  }
>;

/**
 * `onBlocked` receives the ids actually blocked after each committed batch,
 * even if a later batch fails or a concurrent block is reported.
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
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
      google_user_email: kilocode_users.google_user_email,
    })
    .from(kilocode_users)
    .where(
      or(
        sql`${kilocode_users.id} = ANY(${sql.param(idsOrEmails)}::text[])`,
        sql`${kilocode_users.google_user_email} = ANY(${sql.param(idsOrEmails)}::text[])`
      )
    );

  const existingSet = new Set<string>();
  const blocked: string[] = [];
  const valid: string[] = [];
  for (const row of existing) {
    existingSet.add(row.id);
    existingSet.add(row.google_user_email);
    if (isBlockedAccount(row)) blocked.push(row.id);
    else if (valid.length < 10_000) valid.push(row.id);
  }
  const missing = idsOrEmails.filter(id => !existingSet.has(id));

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

  const blockedAt = new Date().toISOString();
  const skipped: string[] = [];
  let updatedCount = 0;
  for (let i = 0; i < valid.length; i += ACCOUNT_BLOCK_BATCH_SIZE) {
    const batch = valid.slice(i, i + ACCOUNT_BLOCK_BATCH_SIZE);
    let updatedIds: string[];
    try {
      updatedIds = await blockUsers({
        where: inArray(kilocode_users.id, batch),
        reason,
        blockedByKiloUserId,
        blockedAt,
      });
    } catch {
      let states;
      try {
        // A locking read waits for any still-running write to resolve before checking its outcome.
        states = await db
          .select({
            id: kilocode_users.id,
            blocked_at: kilocode_users.blocked_at,
            blocked_reason: kilocode_users.blocked_reason,
            matchesAttempt: sql<boolean | null>`(
              ${eq(kilocode_users.blocked_at, blockedAt)} AND
              ${eq(kilocode_users.blocked_reason, reason)} AND
              ${eq(kilocode_users.blocked_by_kilo_user_id, blockedByKiloUserId)}
            )`,
          })
          .from(kilocode_users)
          .where(inArray(kilocode_users.id, batch))
          .for('update');
      } catch {
        return {
          success: false,
          error: `Confirmed ${updatedCount} of ${valid.length} blocks. The last batch's outcome is unknown. Re-check these accounts before retrying.`,
          foundIds: [],
          batchFailure: { code: 'batch_outcome_unknown', committedCount: updatedCount },
        };
      }

      const committedIds: string[] = [];
      const remainingIds: string[] = [];
      for (const row of states) {
        if (row.matchesAttempt) committedIds.push(row.id);
        else if (!isBlockedAccount(row)) remainingIds.push(row.id);
      }
      updatedCount += committedIds.length;
      if (committedIds.length > 0) await onBlocked?.(committedIds);
      if (updatedCount === valid.length) return successResult({ updatedCount });

      remainingIds.push(...valid.slice(i + batch.length));
      const retry = remainingIds.length ? ' Retry with the remaining IDs.' : '';
      return {
        success: false,
        error: `Blocked ${updatedCount} of ${valid.length} users. Bulk block was interrupted.${retry}`,
        foundIds: remainingIds,
        batchFailure: { code: 'batch_write_failed', committedCount: updatedCount },
      };
    }
    updatedCount += updatedIds.length;
    if (updatedIds.length > 0) await onBlocked?.(updatedIds);

    // The guarded write may skip users who were blocked since the preflight.
    if (updatedIds.length < batch.length) {
      const updated = new Set(updatedIds);
      for (const id of batch) if (!updated.has(id)) skipped.push(id);
    }
  }
  if (skipped.length > 0) {
    return {
      success: false,
      error: `${skipped.length} users were concurrently blocked during the operation and were skipped: ${skipped.slice(0, 50).join(' ')}${skipped.length > 50 ? ` …(+${skipped.length - 50} more)` : ''}`,
      foundIds: skipped,
    };
  }

  return successResult({ updatedCount });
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
