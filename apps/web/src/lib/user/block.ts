import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { internal_read_proxy_revocations, kilocode_users } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  closeBlockedAccounts,
  scheduleDeviceSessionRealtimeClose,
} from '@/lib/auth/device-session-realtime';
import { revokeUserSessions } from '@/lib/user/session-revocation';
import {
  enqueueUserAuthorities,
  userAuthorityActor,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  requiresWebAuthorityHold,
  runHeldWebAuthorityMutation,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';

export const ACCOUNT_BLOCK_BATCH_SIZE = 1000;
export const unblockedUserCondition = sql`${isNull(kilocode_users.blocked_at)} AND ${isNull(kilocode_users.blocked_reason)}`;

export type BlockUserParams = {
  kiloUserId: string;
  reason: string;
  blockedByKiloUserId?: string | null;
  /** Run inside an existing transaction; defaults to a new transaction. */
  dbOrTx?: DrizzleTransaction;
};

/**
 * Block a single user.
 *
 * Sets `blocked_reason`/`blocked_at`/`blocked_by_kilo_user_id` and rotates
 * `api_token_pepper` so every previously-issued API token is invalidated on
 * every service that validates the pepper against the database. The update is
 * guarded by both block fields being null so an existing block is never
 * overwritten and callers can detect the unblocked-to-blocked transition.
 *
 * Also in the same transaction, through `revokeUserSessions`: revokes step-up
 * proofs, denies pending or approved device auth requests, revokes device
 * sessions with their unconsumed refresh tokens, deletes native attested keys,
 * and deletes unconsumed app-shell hand-off tokens.
 *
 * @returns `true` if this call transitioned the user from unblocked to blocked,
 * `false` if the user was already blocked (or does not exist).
 */
export async function blockUser(params: BlockUserParams): Promise<boolean> {
  const where = eq(kilocode_users.id, params.kiloUserId);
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
            .where(and(where, unblockedUserCondition))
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
          const changed = await applyBlock(tx, { ...params, where, blockedAt });
          return { value: changed.length > 0, effects: changed.length > 0 ? effects : [] };
        },
      })) ?? false;
    if (blocked) await scheduleDeviceSessionRealtimeClose({ kiloUserId: params.kiloUserId });
    return blocked;
  }
  const blockedIds = await blockUsers({ where, ...params, tx: params.dbOrTx });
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
  tx?: DrizzleTransaction;
};

async function applyBlock(tx: DrizzleTransaction, params: BlockUsersParams) {
  const rows = await tx
    .update(kilocode_users)
    .set({
      blocked_reason: params.reason,
      blocked_at: params.blockedAt ?? new Date().toISOString(),
      blocked_by_kilo_user_id: params.blockedByKiloUserId ?? null,
      api_token_pepper: sql`gen_random_uuid()::text`,
      internal_read_proxy_generation: sql`${kilocode_users.internal_read_proxy_generation} + 1`,
    })
    .where(and(params.where, unblockedUserCondition))
    .returning({
      id: kilocode_users.id,
      isAdmin: kilocode_users.is_admin,
      canUseReadProxy: kilocode_users.can_use_internal_read_proxy,
      generation: kilocode_users.internal_read_proxy_generation,
    });
  const ids = rows.map(row => row.id);
  const readProxyRows = rows.filter(row => row.isAdmin || row.canUseReadProxy || row.generation > 2);
  if (readProxyRows.length > 0) {
    await tx.insert(internal_read_proxy_revocations).values(
      readProxyRows.map(row => ({
        user_id: row.id,
        target_generation: row.generation,
        reason: 'account_blocked',
      }))
    );
  }
  if (ids.length > 0)
    await revokeUserSessions(tx, ids, { stepUp: 'blocked', deviceSession: 'user_blocked' });
  return ids;
}

export async function blockUsers(params: BlockUsersParams): Promise<string[]> {
  async function run(tx: DrizzleTransaction): Promise<string[]> {
    const blockedIds = await applyBlock(tx, params);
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

  return params.tx ? run(params.tx) : withWebAuthorityWriter(run);
}

export async function blockUsersAndCloseSockets(
  params: Omit<BlockUsersParams, 'tx'>,
  deadlineAt?: number
) {
  const blockedIds = await blockUsers(params);
  const unconfirmedClosures = await closeBlockedAccounts(blockedIds, deadlineAt);
  return { blockedIds, unconfirmedClosures };
}
