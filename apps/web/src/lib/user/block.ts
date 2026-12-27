import { and, eq, sql, type SQL } from 'drizzle-orm';
import { unblockedAccountSql } from '@kilocode/db';
import { kilocode_users } from '@kilocode/db/schema';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  closeBlockedAccounts,
  scheduleDeviceSessionRealtimeClose,
} from '@/lib/auth/device-session-realtime';
import { revokeUserSessions } from '@/lib/user/session-revocation';
import { revokeOpenSupportGrantsForActors } from '@/lib/admin/support-access-revocation';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { invalidateOpenAiChatGptConnectorCache } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import {
  enqueueUserAuthorities,
  revokeInternalReadProxyForSubjects,
  userAuthorityActor,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  requiresWebAuthorityHold,
  runHeldWebAuthorityMutation,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { evictBotInferenceTokens } from '@/lib/bot/inference-token-cache';
export const ACCOUNT_BLOCK_BATCH_SIZE = 1000;
export const unblockedUserCondition = unblockedAccountSql();

export type BlockUserParams = {
  kiloUserId: string;
  reason: string;
  blockedByKiloUserId?: string | null;
  /**
   * Run inside an existing transaction; defaults to a new transaction. A
   * caller-owned transaction commits later and must call
   * `invalidateOpenAiChatGptConnectorCache` for the user after commit.
   */
  dbOrTx?: DrizzleTransaction;
};

/**
 * Block a single user.
 *
 * Sets `blocked_reason`/`blocked_at`/`blocked_by_kilo_user_id` and rotates
 * `api_token_pepper` and `web_session_pepper` so every previously-issued API
 * token and legacy browser authority is invalidated on every service that
 * validates the pepper against the database. Rotating the Web pepper on block
 * keeps an unblock from resurrecting cookies and pepper-bound proofs minted
 * before the block. The update is
 * guarded by both block fields being null so an existing block is never
 * overwritten and callers can detect the unblocked-to-blocked transition.
 *
 * Also in the same transaction, through `revokeUserSessions`: revokes step-up
 * proofs, denies pending or approved device auth requests, revokes device
 * sessions with their unconsumed refresh tokens, deletes native attested keys,
 * and deletes unconsumed app-shell hand-off tokens.
 *
 * @returns `true` if this call transitioned the user from unblocked to blocked,
 * `false` if the user was already blocked, does not exist, or is a superadmin.
 */
export async function blockUser(params: BlockUserParams): Promise<boolean> {
  assertNotReservedBlockReason(params.reason);
  const where = eq(kilocode_users.id, params.kiloUserId);
  let revokedDeviceSessionIds: string[] = [];
  if (!params.dbOrTx && (await requiresWebAuthorityHold(params.kiloUserId))) {
    const actor = userAuthorityActor(params.blockedByKiloUserId, 'access-block');
    const blockedAt = new Date().toISOString();
    const effects = [{ kind: 'revoke', body: { actor, reason: 'access_block' } }] as const;
    const blocked =
      (await runHeldWebAuthorityMutation({
        subject: params.kiloUserId,
        async plan(tx) {
          const [row] = await tx
            .select({ id: kilocode_users.id })
            .from(kilocode_users)
            .where(and(where, unblockedUserCondition, eq(kilocode_users.is_super_admin, false)))
            .for('update');
          return row
            ? {
                mutation: [
                  'access-block',
                  row.id,
                  params.reason,
                  blockedAt,
                  params.blockedByKiloUserId ?? null,
                ],
                effects,
              }
            : null;
        },
        async apply(tx) {
          const { ids: changed, revokedDeviceSessionIds: revoked } = await applyBlock(tx, {
            ...params,
            where,
            blockedAt,
          });
          revokedDeviceSessionIds = revoked;
          return { value: changed.length > 0, effects: changed.length > 0 ? effects : [] };
        },
      })) ?? false;
    if (blocked) {
      for (const sessionId of revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
      invalidateOpenAiChatGptConnectorCache(params.kiloUserId);
      evictBotInferenceTokens({ subject: params.kiloUserId });
      await scheduleDeviceSessionRealtimeClose({ kiloUserId: params.kiloUserId });
    }
    return blocked;
  }
  const blockedIds = await blockUsers({ where, ...params, tx: params.dbOrTx });
  if (blockedIds.length > 0) evictBotInferenceTokens({ subject: params.kiloUserId });
  if (blockedIds.length > 0 && !params.dbOrTx) {
    await scheduleDeviceSessionRealtimeClose({ kiloUserId: params.kiloUserId });
  }
  return blockedIds.length > 0;
}

/** Applies blockUser's transition to a bounded batch and returns the ids actually blocked. */
type BlockUsersParams = {
  where: SQL;
  reason: string;
  blockedByKiloUserId?: string | null;
  /** Share the original timestamp across batches in a single admin operation. */
  blockedAt?: string;
  /** A caller-owned transaction commits later; the caller invalidates the connector cache after commit. */
  tx?: DrizzleTransaction;
};

export function isReservedDeletionBlockReason(reason: string) {
  return isGoneOrDeletingBlockedReason(reason) || isGoneOrDeletingBlockedReason(reason.trim());
}

export function assertNotReservedBlockReason(reason: string) {
  if (isReservedDeletionBlockReason(reason)) {
    throw new Error('Block reason prefix is reserved for account deletion');
  }
}

async function applyBlock(tx: DrizzleTransaction, params: BlockUsersParams) {
  const rows = await tx
    .update(kilocode_users)
    .set({
      blocked_reason: params.reason,
      blocked_at: params.blockedAt ?? new Date().toISOString(),
      blocked_by_kilo_user_id: params.blockedByKiloUserId ?? null,
      api_token_pepper: sql`gen_random_uuid()::text`,
      web_session_pepper: sql`gen_random_uuid()::text`,
    })
    .where(and(params.where, unblockedUserCondition, eq(kilocode_users.is_super_admin, false)))
    .returning({ id: kilocode_users.id });
  const ids = rows.map(row => row.id);
  let revokedDeviceSessionIds: string[] = [];
  if (ids.length > 0) {
    revokedDeviceSessionIds = await revokeUserSessions(tx, ids, {
      stepUp: 'blocked',
      deviceSession: 'user_blocked',
    });
    await revokeOpenSupportGrantsForActors(tx, {
      actorKiloUserIds: ids,
      reason: 'actor account blocked',
      performedByKiloUserId: params.blockedByKiloUserId ?? null,
    });
    // When webAuthorityEnabled() is true, enqueueUserAuthorities/runHeldWebAuthorityMutation invokes
    // revokeInternalReadProxyOnAuthorityEvents once; when disabled, revoke directly here.
    if (!webAuthorityEnabled()) {
      await revokeInternalReadProxyForSubjects(tx, ids, 'account_blocked');
    }
  }
  return { ids, revokedDeviceSessionIds };
}

export async function blockUsers(params: BlockUsersParams): Promise<string[]> {
  assertNotReservedBlockReason(params.reason);
  // Device sessions revoked by the block, dropped from this instance's cache
  // only after the committing transaction returns.
  let revokedDeviceSessionIds: string[] = [];
  async function run(tx: DrizzleTransaction): Promise<string[]> {
    const { ids: blockedIds, revokedDeviceSessionIds: revoked } = await applyBlock(tx, params);
    revokedDeviceSessionIds = revoked;
    if (blockedIds.length > 0) {
      if (webAuthorityEnabled()) {
        const actor = userAuthorityActor(params.blockedByKiloUserId, 'access-block');
        await enqueueUserAuthorities(
          tx,
          blockedIds.map(subject => ({
            kind: 'revoke',
            subject,
            body: { actor, reason: 'access_block' },
          }))
        );
      }
    }
    return blockedIds;
  }

  const blockedIds = params.tx ? await run(params.tx) : await withWebAuthorityWriter(run);
  // Only an owned transaction has committed by now; a caller-owned `tx`
  // commits later, and its owner then calls `scheduleDeviceSessionRealtimeClose`,
  // which closes the sockets and drops the cached sessions.
  if (!params.tx) {
    for (const sessionId of revokedDeviceSessionIds) {
      invalidateDeviceSession(sessionId);
    }
    for (const blockedId of blockedIds) {
      invalidateOpenAiChatGptConnectorCache(blockedId);
      evictBotInferenceTokens({ subject: blockedId });
    }
  }
  return blockedIds;
}

export async function blockUsersAndCloseSockets(
  params: Omit<BlockUsersParams, 'tx'>,
  deadlineAt?: number
) {
  const blockedIds = await blockUsers(params);
  const unconfirmedClosures = await closeBlockedAccounts(blockedIds, deadlineAt);
  return { blockedIds, unconfirmedClosures };
}
