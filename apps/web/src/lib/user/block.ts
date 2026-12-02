import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { revokeUserSessions } from '@/lib/user/session-revocation';
import {
  enqueueUserAuthorities,
  userAuthorityActor,
  webAuthorityEnabled,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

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
  const blockedIds = await blockUsers({
    where: eq(kilocode_users.id, params.kiloUserId),
    reason: params.reason,
    blockedByKiloUserId: params.blockedByKiloUserId,
    tx: params.dbOrTx,
  });
  return blockedIds.length > 0;
}

/** Applies blockUser's transition to a bounded batch and returns the ids actually blocked. */
export async function blockUsers(params: {
  where: SQL;
  reason: string;
  blockedByKiloUserId?: string | null;
  /** Share the original timestamp across batches in a single admin operation. */
  blockedAt?: string;
  tx?: DrizzleTransaction;
}): Promise<string[]> {
  async function run(tx: DrizzleTransaction): Promise<string[]> {
    const rows = await tx
      .update(kilocode_users)
      .set({
        blocked_reason: params.reason,
        blocked_at: params.blockedAt ?? new Date().toISOString(),
        blocked_by_kilo_user_id: params.blockedByKiloUserId ?? null,
        api_token_pepper: sql`gen_random_uuid()::text`,
      })
      .where(and(params.where, unblockedUserCondition))
      .returning({ id: kilocode_users.id });

    const blockedIds = rows.map(row => row.id);
    if (blockedIds.length > 0) {
      await revokeUserSessions(tx, blockedIds, {
        stepUp: 'blocked',
        deviceSession: 'user_blocked',
      });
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

  return params.tx ? run(params.tx) : db.transaction(run);
}
