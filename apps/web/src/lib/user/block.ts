import { and, eq, isNull, notInArray, sql, type SQL } from 'drizzle-orm';
import { kilocode_users, uts_web_authority_versions } from '@kilocode/db/schema';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import { db as defaultDb, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  closeBlockedAccounts,
  scheduleDeviceSessionRealtimeClose,
} from '@/lib/auth/device-session-realtime';
import { revokeUserSessions } from '@/lib/user/session-revocation';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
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
export const ACCOUNT_BLOCK_BATCH_SIZE = 1000;
export const unblockedUserCondition = sql`${isNull(kilocode_users.blocked_at)} AND ${isNull(kilocode_users.blocked_reason)}`;

export type BlockUserParams = {
  kiloUserId: string;
  reason: string;
  blockedByKiloUserId?: string | null;
  /** Run inside an existing transaction; defaults to a new transaction. */
  dbOrTx?: DrizzleTransaction;
  /**
   * Caller-owned transaction: receives the device session ids revoked by this
   * block so the caller can drop them from the local cache after it commits.
   */
  revokedDeviceSessionIds?: string[];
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
    if (params.revokedDeviceSessionIds) {
      params.revokedDeviceSessionIds.push(...revokedDeviceSessionIds);
    }
    if (blocked) {
      for (const sessionId of revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
      await scheduleDeviceSessionRealtimeClose({ kiloUserId: params.kiloUserId });
    }
    return blocked;
  }
  const blockedIds = await blockUsers({
    where,
    reason: params.reason,
    blockedByKiloUserId: params.blockedByKiloUserId,
    tx: params.dbOrTx,
    revokedDeviceSessionIds: params.revokedDeviceSessionIds,
  });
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
  /**
   * Caller-owned transaction: receives the device session ids revoked by this
   * block so the caller can drop them from the local cache after it commits.
   */
  revokedDeviceSessionIds?: string[];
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
    // When webAuthorityEnabled() is true, enqueueUserAuthorities/runHeldWebAuthorityMutation invokes
    // revokeInternalReadProxyOnAuthorityEvents once; when disabled, revoke directly here.
    if (!webAuthorityEnabled()) {
      await revokeInternalReadProxyForSubjects(tx, ids, 'account_blocked');
    }
  }
  return { ids, revokedDeviceSessionIds };
}

async function heldWebAuthorityUserIds(
  fromDb: typeof defaultDb | DrizzleTransaction,
  where: SQL
): Promise<string[]> {
  const rows = await fromDb
    .selectDistinct({ id: kilocode_users.id })
    .from(kilocode_users)
    .innerJoin(
      uts_web_authority_versions,
      and(
        eq(uts_web_authority_versions.stream, 'user'),
        sql`${uts_web_authority_versions.subject} = ${kilocode_users.id}::text`,
        eq(uts_web_authority_versions.hold_required, true),
        eq(uts_web_authority_versions.deleted, false)
      )
    )
    .where(and(where, unblockedUserCondition, eq(kilocode_users.is_super_admin, false)));
  return rows.map(row => row.id);
}

async function blockHeldUser(
  subject: string,
  params: Pick<BlockUsersParams, 'reason' | 'blockedByKiloUserId' | 'blockedAt'>
): Promise<{ blocked: boolean; revokedDeviceSessionIds: string[] }> {
  const where = eq(kilocode_users.id, subject);
  const actor = userAuthorityActor(params.blockedByKiloUserId, 'access-block');
  const blockedAt = params.blockedAt ?? new Date().toISOString();
  const effects = [{ kind: 'revoke', body: { actor, reason: 'access_block' } }] as const;
  let revokedDeviceSessionIds: string[] = [];
  const blocked =
    (await runHeldWebAuthorityMutation({
      subject,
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
          where,
          reason: params.reason,
          blockedByKiloUserId: params.blockedByKiloUserId,
          blockedAt,
        });
        revokedDeviceSessionIds = revoked;
        return { value: changed.length > 0, effects: changed.length > 0 ? effects : [] };
      },
    })) ?? false;
  return { blocked, revokedDeviceSessionIds };
}

const committedBlockedIdsByError = new WeakMap<object, string[]>();

export function committedBlockedIdsFromError(error: unknown): string[] {
  if (typeof error !== 'object' || error === null) return [];
  return committedBlockedIdsByError.get(error) ?? [];
}

export async function blockUsers(params: BlockUsersParams): Promise<string[]> {
  assertNotReservedBlockReason(params.reason);
  const tx = params.tx;
  if (tx) {
    const { ids: blockedIds, revokedDeviceSessionIds: revoked } = await applyBlock(tx, params);
    for (const subject of blockedIds) {
      if (await requiresWebAuthorityHold(subject, tx)) {
        throw new Error('Enrolled authority mutation has no prepared hold');
      }
    }
    if (blockedIds.length > 0 && webAuthorityEnabled()) {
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
    if (params.revokedDeviceSessionIds) params.revokedDeviceSessionIds.push(...revoked);
    return blockedIds;
  }

  const blockedIds: string[] = [];
  const committedRevokedDeviceSessionIds: string[] = [];
  const blockHeldSubjects = async (subjects: string[]) => {
    for (const subject of subjects) {
      const held = await blockHeldUser(subject, params);
      if (held.blocked) {
        blockedIds.push(subject);
        committedRevokedDeviceSessionIds.push(...held.revokedDeviceSessionIds);
        for (const sessionId of held.revokedDeviceSessionIds) {
          invalidateDeviceSession(sessionId);
        }
      }
    }
  };
  const throwWithCommitted = (error: unknown): never => {
    if (params.revokedDeviceSessionIds && committedRevokedDeviceSessionIds.length > 0) {
      params.revokedDeviceSessionIds.push(...committedRevokedDeviceSessionIds);
    }
    if (blockedIds.length > 0 && typeof error === 'object' && error !== null) {
      committedBlockedIdsByError.set(error, [...blockedIds]);
    }
    throw error;
  };

  try {
    const heldIds = await heldWebAuthorityUserIds(defaultDb, params.where);
    await blockHeldSubjects(heldIds);

    let revokedDeviceSessionIds: string[] = [];
    let remainingHeldIds: string[] = [];
    const bulkBlockedIds = await withWebAuthorityWriter(async tx => {
      remainingHeldIds = await heldWebAuthorityUserIds(tx, params.where);
      const where =
        remainingHeldIds.length > 0
          ? (and(params.where, notInArray(kilocode_users.id, remainingHeldIds)) ?? params.where)
          : params.where;
      const { ids, revokedDeviceSessionIds: revoked } = await applyBlock(tx, { ...params, where });
      revokedDeviceSessionIds = revoked;
      if (ids.length > 0 && webAuthorityEnabled()) {
        const actor = userAuthorityActor(params.blockedByKiloUserId, 'access-block');
        await enqueueUserAuthorities(
          tx,
          ids.map(subject => ({
            kind: 'revoke',
            subject,
            body: { actor, reason: 'access_block' },
          }))
        );
      }
      return ids;
    });
    for (const sessionId of revokedDeviceSessionIds) {
      invalidateDeviceSession(sessionId);
    }
    blockedIds.push(...bulkBlockedIds);
    committedRevokedDeviceSessionIds.push(...revokedDeviceSessionIds);

    await blockHeldSubjects(remainingHeldIds);
  } catch (error) {
    throwWithCommitted(error);
  }
  if (params.revokedDeviceSessionIds) {
    params.revokedDeviceSessionIds.push(...committedRevokedDeviceSessionIds);
  }
  return blockedIds;
}

type WithBlockUserTransactionOptions = {
  database?: typeof defaultDb;
};

type BlockUserTransactionOutcome<T> = {
  value: T;
  revokedDeviceSessionIds: string[];
};

/**
 * Runs caller writes and the user's block transition atomically. Hold-enrolled
 * subjects go through a prepared UTS hold while every other path uses the
 * normal authority writer. Revoked device sessions are dropped from this
 * instance's cache only after the transaction commits.
 */
export async function withBlockUserTransaction<T>(
  params: Omit<BlockUserParams, 'dbOrTx' | 'revokedDeviceSessionIds'>,
  work: (tx: DrizzleTransaction, block: () => Promise<boolean>) => Promise<T>,
  options?: WithBlockUserTransactionOptions
): Promise<T> {
  assertNotReservedBlockReason(params.reason);
  const where = eq(kilocode_users.id, params.kiloUserId);
  const blockedAt = new Date().toISOString();
  const actor = userAuthorityActor(params.blockedByKiloUserId, 'access-block');
  const effects = [{ kind: 'revoke', body: { actor, reason: 'access_block' } }] as const;

  if (await requiresWebAuthorityHold(params.kiloUserId, options?.database)) {
    const outcome = await runHeldWebAuthorityMutation<BlockUserTransactionOutcome<T>>(
      {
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
          let attempted = false;
          let blocked = false;
          let revokedDeviceSessionIds: string[] = [];
          const block = async () => {
            if (attempted) return blocked;
            attempted = true;
            const applied = await applyBlock(tx, {
              where,
              reason: params.reason,
              blockedByKiloUserId: params.blockedByKiloUserId,
              blockedAt,
            });
            revokedDeviceSessionIds = applied.revokedDeviceSessionIds;
            blocked = applied.ids.length > 0;
            return blocked;
          };
          const value = await work(tx, block);
          return {
            value: { value, revokedDeviceSessionIds },
            effects: blocked ? effects : [],
          };
        },
      },
      undefined,
      options?.database ? { database: options.database } : undefined
    );
    if (outcome) {
      for (const sessionId of outcome.revokedDeviceSessionIds) {
        invalidateDeviceSession(sessionId);
      }
      return outcome.value;
    }
  }

  const run = (tx: DrizzleTransaction): Promise<BlockUserTransactionOutcome<T>> => {
    let attempted = false;
    let blocked = false;
    let revokedDeviceSessionIds: string[] = [];
    const block = async () => {
      if (attempted) return blocked;
      attempted = true;
      const applied = await applyBlock(tx, {
        where,
        reason: params.reason,
        blockedByKiloUserId: params.blockedByKiloUserId,
        blockedAt,
      });
      revokedDeviceSessionIds = applied.revokedDeviceSessionIds;
      blocked = applied.ids.length > 0;
      if (blocked && webAuthorityEnabled()) {
        await enqueueUserAuthorities(tx, [
          {
            kind: 'revoke',
            subject: params.kiloUserId,
            body: { actor, reason: 'access_block' },
          },
        ]);
      }
      return blocked;
    };
    return work(tx, block).then(value => ({ value, revokedDeviceSessionIds }));
  };
  const outcome = options?.database
    ? await withWebAuthorityWriter(run, { database: options.database })
    : await withWebAuthorityWriter(run);
  for (const sessionId of outcome.revokedDeviceSessionIds) {
    invalidateDeviceSession(sessionId);
  }
  return outcome.value;
}

/**
 * Applies a guarded block transition inside a transaction owned by a prepared
 * UTS web-authority hold (or by a verified non-hold caller). The caller owns
 * authority-event emission and device-session cache invalidation after commit.
 */
export async function applyBlockedUserTransition(
  tx: DrizzleTransaction,
  params: Pick<BlockUserParams, 'kiloUserId' | 'reason' | 'blockedByKiloUserId'> & {
    blockedAt?: string;
  }
): Promise<{ blocked: boolean; revokedDeviceSessionIds: string[] }> {
  assertNotReservedBlockReason(params.reason);
  const { ids, revokedDeviceSessionIds } = await applyBlock(tx, {
    where: eq(kilocode_users.id, params.kiloUserId),
    reason: params.reason,
    blockedByKiloUserId: params.blockedByKiloUserId,
    blockedAt: params.blockedAt,
  });
  return { blocked: ids.length > 0, revokedDeviceSessionIds };
}

export async function blockUsersAndCloseSockets(
  params: Omit<BlockUsersParams, 'tx'>,
  deadlineAt?: number
) {
  let blockedIds: string[];
  try {
    blockedIds = await blockUsers(params);
  } catch (error) {
    const committedIds = committedBlockedIdsFromError(error);
    if (committedIds.length > 0) {
      await closeBlockedAccounts(committedIds, deadlineAt);
    }
    throw error;
  }
  const unconfirmedClosures = await closeBlockedAccounts(blockedIds, deadlineAt);
  return { blockedIds, unconfirmedClosures };
}
