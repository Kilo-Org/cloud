import { createHash } from 'node:crypto';
import {
  accumulateUnconfirmedDeviceClosures,
  emptyUnconfirmedDeviceClosures,
  type UnconfirmedDeviceClosures,
} from '@/lib/auth/device-session-realtime';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db/schema';
import {
  goneOrDeletingBlockedReasonSql,
  isGoneOrDeletingBlockedReason,
  isRetiredInternalBotBlockedReason,
  retiredInternalBotBlockedReasonSql,
} from '@kilocode/db/user-soft-delete';
import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { successResult, type CustomResult } from '@kilocode/web-shared/lib/maybe-result';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { ACCOUNT_BLOCK_BATCH_SIZE, blockUsersAndCloseSockets } from '@/lib/user/block';
import { invalidateOpenAiChatGptConnectorCache } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import { invalidateAccountDeduplicationCache } from '@/lib/admin/account-deduplication';
import { webAccountCopyEnabled } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import {
  enqueueUserAuthorities,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

export type BulkBlockResponse = CustomResult<
  {
    updatedCount: number;
    alreadyBlockedCount: number;
    skippedCount: number;
    unconfirmedClosures: UnconfirmedDeviceClosures;
  },
  {
    error: string;
    foundIds: string[];
    forbiddenSuperadmin?: boolean;
    batchFailure?: {
      code: 'batch_outcome_unknown';
      committedCount: number;
      batchSize: number;
      unconfirmedClosures: UnconfirmedDeviceClosures;
    };
  }
>;

function normalizeBulkBlockIdentifiers(kilo_user_emails_or_ids: readonly string[]): string[] {
  return [...new Set(kilo_user_emails_or_ids.map(id => id.trim()).filter(Boolean))];
}

/**
 * SHA-256 hex digest of the canonical sorted recipient set `bulkBlockUsers`
 * acts on, or null when the list holds no non-empty identifiers. Binds the
 * REST bulk-block step-up proof to the exact recipient set without putting raw
 * emails or unbounded lists in the binding descriptor.
 */
export function bulkBlockRecipientSetDigest(
  kilo_user_emails_or_ids: readonly string[]
): string | null {
  const recipients = normalizeBulkBlockIdentifiers(kilo_user_emails_or_ids).sort();
  if (recipients.length === 0) return null;
  return createHash('sha256').update(JSON.stringify(recipients)).digest('hex');
}

/**
 * `onBlocked` receives the ids actually blocked after each committed batch,
 * even if a later batch's outcome is unknown.
 */
export async function bulkBlockUsers(
  kilo_user_emails_or_ids: string[],
  block_reason: string,
  blockedByKiloUserId: string,
  onBlocked?: (userIds: string[]) => Promise<void>
): Promise<BulkBlockResponse> {
  const reason = block_reason.trim();
  if (isGoneOrDeletingBlockedReason(reason)) {
    return {
      success: false,
      error: 'Block reason prefix is reserved for account deletion',
      foundIds: [],
    };
  }
  if (isRetiredInternalBotBlockedReason(reason)) {
    return {
      success: false,
      error: 'Block reason prefix is reserved for internal bot retirement',
      foundIds: [],
    };
  }
  if (reason === 'service-account-deleted') {
    return {
      success: false,
      error: 'Block reason is reserved for service account deletion',
      foundIds: [],
    };
  }
  const idsOrEmails = normalizeBulkBlockIdentifiers(kilo_user_emails_or_ids);

  const existing = await db
    .select({
      id: kilocode_users.id,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
      google_user_email: kilocode_users.google_user_email,
      is_super_admin: kilocode_users.is_super_admin,
    })
    .from(kilocode_users)
    .where(
      or(
        sql`${kilocode_users.id} = ANY(${sql.param(idsOrEmails)}::text[])`,
        sql`${kilocode_users.google_user_email} = ANY(${sql.param(idsOrEmails)}::text[])`
      )
    );

  const existingSet = new Set<string>();
  let alreadyBlockedCount = 0;
  const valid: string[] = [];
  let hasSuperadminTarget = false;
  for (const row of existing) {
    existingSet.add(row.id);
    existingSet.add(row.google_user_email);
    if (row.is_super_admin) {
      hasSuperadminTarget = true;
      continue;
    }
    if (isBlockedAccount(row)) alreadyBlockedCount++;
    else valid.push(row.id);
  }
  if (hasSuperadminTarget) {
    return {
      success: false,
      error: 'Cannot bulk-block superadmin accounts',
      foundIds: valid,
      forbiddenSuperadmin: true,
    };
  }
  const missing = idsOrEmails.filter(id => !existingSet.has(id));

  if (missing.length > 0) {
    const error = `${missing.length} users not found: ${missing.slice(0, 50).join(' ')}${missing.length > 50 ? ` …(+${missing.length - 50} more)` : ''}`;
    return { success: false, error, foundIds: valid };
  }

  const blockedAt = new Date().toISOString();
  let skippedCount = 0;
  let updatedCount = 0;
  const unconfirmedClosures = emptyUnconfirmedDeviceClosures();
  for (let i = 0; i < valid.length; i += ACCOUNT_BLOCK_BATCH_SIZE) {
    const batch = valid.slice(i, i + ACCOUNT_BLOCK_BATCH_SIZE);
    let updatedIds: string[];
    try {
      const result = await blockUsersAndCloseSockets({
        where: sql`${inArray(kilocode_users.id, batch)} AND ${eq(kilocode_users.is_super_admin, false)}`,
        reason,
        blockedByKiloUserId,
        blockedAt,
      });
      updatedIds = result.blockedIds;
      accumulateUnconfirmedDeviceClosures(unconfirmedClosures, result.unconfirmedClosures);
    } catch {
      return {
        success: false,
        error: `Confirmed ${updatedCount} blocks. Already blocked: ${alreadyBlockedCount}. Batch outcome unknown; re-check and resubmit the IDs shown.`,
        foundIds: valid.slice(i),
        batchFailure: {
          code: 'batch_outcome_unknown',
          committedCount: updatedCount,
          batchSize: batch.length,
          unconfirmedClosures,
        },
      };
    }
    updatedCount += updatedIds.length;
    if (updatedIds.length > 0) await onBlocked?.(updatedIds);

    skippedCount += batch.length - updatedIds.length;
  }
  return successResult({ updatedCount, alreadyBlockedCount, skippedCount, unconfirmedClosures });
}

export async function unblockBulkBlockedUsers(
  blocked_reason: string,
  date: string,
  blockedByKiloUserId: string | null
) {
  const trimmedReason = blocked_reason.trim();
  if (
    isRetiredInternalBotBlockedReason(trimmedReason) ||
    trimmedReason === 'service-account-deleted'
  ) {
    return { updatedCount: 0, unblockedUserIds: [] };
  }
  const blockedByCondition = blockedByKiloUserId
    ? eq(kilocode_users.blocked_by_kilo_user_id, blockedByKiloUserId)
    : isNull(kilocode_users.blocked_by_kilo_user_id);

  const update = (executor: typeof db | DrizzleTransaction) =>
    executor
      .update(kilocode_users)
      .set({
        blocked_reason: null,
        blocked_at: null,
        blocked_by_kilo_user_id: null,
      })
      .where(
        and(
          eq(kilocode_users.blocked_reason, trimmedReason),
          sql<boolean>`DATE(COALESCE(${kilocode_users.blocked_at}, ${kilocode_users.updated_at})) = ${date}`,
          sql`NOT COALESCE(${retiredInternalBotBlockedReasonSql(kilocode_users.blocked_reason)}, false)`,
          ne(kilocode_users.blocked_reason, 'service-account-deleted'),
          eq(kilocode_users.is_admin, false),
          eq(kilocode_users.is_super_admin, false),
          webAccountCopyEnabled()
            ? sql`NOT COALESCE(${goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)}, false)`
            : undefined,
          blockedByCondition
        )
      )
      .returning({ id: kilocode_users.id });
  const rows = webAuthorityEnabled()
    ? await withWebAuthorityWriter(async tx => {
        const updated = await update(tx);
        await enqueueUserAuthorities(
          tx,
          updated.map(({ id: subject }) => ({
            kind: 'unblock',
            subject,
            body: { actor: 'system:bulk-unblock', reason: 'access_unblock' },
          }))
        );
        return updated;
      })
    : await update(db);

  for (const row of rows) invalidateOpenAiChatGptConnectorCache(row.id);
  if (rows.length > 0) invalidateAccountDeduplicationCache();
  return { updatedCount: rows.length, unblockedUserIds: rows.map(row => row.id) };
}
