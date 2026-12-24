import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { kilocode_users, uts_web_authority_versions } from '@kilocode/db/schema';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  closeBlockedAccounts,
  scheduleDeviceSessionRealtimeClose,
} from '@/lib/auth/device-session-realtime';
import { revokeUserSessions } from '@/lib/user/session-revocation';
import { revokeOpenSupportGrantsForActors } from '@/lib/admin/support-access-revocation';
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
  WebAuthorityHoldUnavailable,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { evictBotInferenceTokens } from '@/lib/bot/inference-token-cache';
export const ACCOUNT_BLOCK_BATCH_SIZE = 1000;
export const unblockedUserCondition = sql`${isNull(kilocode_users.blocked_at)} AND ${isNull(kilocode_users.blocked_reason)}`;

const holdEnrolledCondition = sql`EXISTS (
  SELECT 1 FROM ${uts_web_authority_versions}
  WHERE ${uts_web_authority_versions.stream} = 'user'
    AND ${uts_web_authority_versions.subject} = ${kilocode_users.id}
    AND ${uts_web_authority_versions.hold_required} = true
    AND ${uts_web_authority_versions.deleted} = false
)`;
const notHoldEnrolledCondition = sql`NOT (${holdEnrolledCondition})`;

export type BlockUserParams = {
  kiloUserId: string;
  reason: string;
  blockedByKiloUserId?: string | null;
  /** Run inside an existing transaction; defaults to a new transaction. */
  dbOrTx?: DrizzleTransaction;
  /** Collects device session ids revoked by the block so the transaction owner can invalidate after commit. */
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
  if (!params.dbOrTx && (await requiresWebAuthorityHold(params.kiloUserId))) {
    const { blocked, revokedDeviceSessionIds } = await blockHeldUser({
      kiloUserId: params.kiloUserId,
      where,
      reason: params.reason,
      blockedByKiloUserId: params.blockedByKiloUserId,
      blockedAt: new Date().toISOString(),
    });
    params.revokedDeviceSessionIds?.push(...revokedDeviceSessionIds);
    if (blocked) {
      for (const sessionId of revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
      evictBotInferenceTokens({ subject: params.kiloUserId });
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

/**
 * Runs a caller's transactional writes together with blocking one user. Hold-enrolled accounts
 * commit the block and the caller's writes under one prepared authority hold; other accounts use
 * a normal authority writer transaction. Local caches are invalidated after commit.
 */
export async function runWithUserBlock<Result>(
  params: {
    kiloUserId: string;
    reason: string;
    blockedByKiloUserId?: string | null;
    /** Database for the enrollment check and settlement transactions; defaults to the global db. */
    database?: typeof db;
    /** Pre-fetched hold enrollment for this account, avoiding an extra read in batch paths. */
    holdEnrolled?: boolean;
  },
  work: (tx: DrizzleTransaction, didBlock: boolean) => Promise<Result>
): Promise<{ didBlock: boolean; result: Result }> {
  assertNotReservedBlockReason(params.reason);
  const database = params.database ?? db;
  const where = eq(kilocode_users.id, params.kiloUserId);
  const blocker = params.blockedByKiloUserId ?? null;
  const actor = userAuthorityActor(blocker, 'access-block');
  const effects = [{ kind: 'revoke', body: { actor, reason: 'access_block' } }] as const;
  const blockedAt = new Date().toISOString();

  const holdEnrolled =
    params.holdEnrolled ?? (await requiresWebAuthorityHold(params.kiloUserId, database));
  if (holdEnrolled) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let didBlock = false;
      let result: Result | undefined;
      let revokedDeviceSessionIds: string[] = [];
      const outcome = await runHeldWebAuthorityMutation({
        subject: params.kiloUserId,
        async plan(tx) {
          const [row] = await tx
            .select({ id: kilocode_users.id })
            .from(kilocode_users)
            .where(and(where, unblockedUserCondition, eq(kilocode_users.is_super_admin, false)))
            .for('update');
          return row
            ? {
                mutation: ['access-block', row.id, params.reason, blockedAt, blocker],
                effects,
              }
            : null;
        },
        async apply(tx) {
          const { ids, revokedDeviceSessionIds: revoked } = await applyBlock(
            tx,
            {
              where,
              reason: params.reason,
              blockedByKiloUserId: blocker,
              blockedAt,
            },
            { rejectHeldTargets: false }
          );
          revokedDeviceSessionIds = revoked;
          didBlock = ids.length > 0;
          result = await work(tx, didBlock);
          return { value: didBlock, effects: didBlock ? effects : [] };
        },
      });
      if (outcome !== null) {
        if (didBlock) {
          for (const sessionId of revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
          evictBotInferenceTokens({ subject: params.kiloUserId });
        }
        return { didBlock, result: result as Result };
      }
      const fallback = await withWebAuthorityWriter(
        async tx => {
          const [target] = await tx
            .select({
              blocked_reason: kilocode_users.blocked_reason,
              blocked_at: kilocode_users.blocked_at,
              is_super_admin: kilocode_users.is_super_admin,
            })
            .from(kilocode_users)
            .where(where)
            .for('update');
          if (target && !target.blocked_reason && !target.blocked_at && !target.is_super_admin) {
            return { kind: 'eligible' as const };
          }
          return { kind: 'done' as const, result: await work(tx, false) };
        },
        { database }
      );
      if (fallback.kind === 'eligible') continue;
      return { didBlock: false, result: fallback.result };
    }
    throw new WebAuthorityHoldUnavailable();
  }

  let revokedDeviceSessionIds: string[] = [];
  const outcome = await withWebAuthorityWriter(
    async tx => {
      const { ids, revokedDeviceSessionIds: revoked } = await applyBlock(tx, {
        where,
        reason: params.reason,
        blockedByKiloUserId: blocker,
        blockedAt,
      });
      revokedDeviceSessionIds = revoked;
      const didBlock = ids.length > 0;
      if (didBlock && webAuthorityEnabled()) {
        await enqueueUserAuthorities(
          tx,
          ids.map(subject => ({
            kind: 'revoke',
            subject,
            body: { actor, reason: 'access_block' },
          }))
        );
      }
      const result = await work(tx, didBlock);
      return { didBlock, result };
    },
    { database }
  );
  if (outcome.didBlock) {
    for (const sessionId of revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
    evictBotInferenceTokens({ subject: params.kiloUserId });
  }
  return outcome;
}

/** Applies blockUser's transition to a bounded batch and returns the ids actually blocked. */
type BlockUsersParams = {
  where: SQL;
  reason: string;
  blockedByKiloUserId?: string | null;
  /** Share the original timestamp across batches in a single admin operation. */
  blockedAt?: string;
  tx?: DrizzleTransaction;
  /** Collects device session ids revoked by the block so the transaction owner can invalidate after commit. */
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

async function applyBlock(
  tx: DrizzleTransaction,
  params: BlockUsersParams,
  { rejectHeldTargets = true }: { rejectHeldTargets?: boolean } = {}
) {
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
    .returning({ id: kilocode_users.id, held: sql<boolean>`${holdEnrolledCondition}` });
  if (rejectHeldTargets && rows.some(row => row.held)) {
    throw new Error('Enrolled authority mutation has no prepared hold');
  }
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

async function blockHeldUser(params: {
  kiloUserId: string;
  where: SQL;
  reason: string;
  blockedByKiloUserId?: string | null;
  blockedAt: string;
}): Promise<{ blocked: boolean; revokedDeviceSessionIds: string[] }> {
  const where = and(params.where, eq(kilocode_users.id, params.kiloUserId)) ?? sql`false`;
  const actor = userAuthorityActor(params.blockedByKiloUserId, 'access-block');
  const effects = [{ kind: 'revoke', body: { actor, reason: 'access_block' } }] as const;
  let revokedDeviceSessionIds: string[] = [];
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
                params.blockedAt,
                params.blockedByKiloUserId ?? null,
              ],
              effects,
            }
          : null;
      },
      async apply(tx) {
        const { ids: changed, revokedDeviceSessionIds: revoked } = await applyBlock(
          tx,
          {
            where,
            reason: params.reason,
            blockedByKiloUserId: params.blockedByKiloUserId,
            blockedAt: params.blockedAt,
          },
          { rejectHeldTargets: false }
        );
        revokedDeviceSessionIds = revoked;
        return { value: changed.length > 0, effects: changed.length > 0 ? effects : [] };
      },
    })) ?? false;
  return { blocked, revokedDeviceSessionIds };
}

export async function blockUsers(
  params: BlockUsersParams,
  onCommitted?: (blockedIds: string[]) => void
): Promise<string[]> {
  assertNotReservedBlockReason(params.reason);
  const blockedAt = params.blockedAt ?? new Date().toISOString();
  const actor = userAuthorityActor(params.blockedByKiloUserId, 'access-block');
  const enqueue = async (tx: DrizzleTransaction, ids: string[]) => {
    if (ids.length === 0 || !webAuthorityEnabled()) return;
    await enqueueUserAuthorities(
      tx,
      ids.map(subject => ({
        kind: 'revoke',
        subject,
        body: { actor, reason: 'access_block' },
      }))
    );
  };

  if (params.tx) {
    const { ids, revokedDeviceSessionIds: revoked } = await applyBlock(params.tx, {
      ...params,
      blockedAt,
    });
    params.revokedDeviceSessionIds?.push(...revoked);
    await enqueue(params.tx, ids);
    return ids;
  }

  const nonHoldResult = await withWebAuthorityWriter(async tx => {
    const { ids, revokedDeviceSessionIds: revoked } = await applyBlock(tx, {
      ...params,
      where: and(params.where, notHoldEnrolledCondition) ?? sql`false`,
      blockedAt,
    });
    await enqueue(tx, ids);
    return { ids, revoked };
  });
  params.revokedDeviceSessionIds?.push(...nonHoldResult.revoked);
  for (const sessionId of nonHoldResult.revoked) invalidateDeviceSession(sessionId);
  for (const id of nonHoldResult.ids) evictBotInferenceTokens({ subject: id });
  const blockedIds = [...nonHoldResult.ids];
  if (nonHoldResult.ids.length > 0) onCommitted?.(nonHoldResult.ids);

  const heldRows = await db
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(
      and(
        params.where,
        unblockedUserCondition,
        eq(kilocode_users.is_super_admin, false),
        holdEnrolledCondition
      )
    );
  for (const row of heldRows) {
    const heldResult = await blockHeldUser({
      kiloUserId: row.id,
      where: params.where,
      reason: params.reason,
      blockedByKiloUserId: params.blockedByKiloUserId,
      blockedAt,
    });
    params.revokedDeviceSessionIds?.push(...heldResult.revokedDeviceSessionIds);
    if (!heldResult.blocked) continue;
    for (const sessionId of heldResult.revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
    evictBotInferenceTokens({ subject: row.id });
    blockedIds.push(row.id);
    onCommitted?.([row.id]);
  }
  return blockedIds;
}

export async function blockUsersAndCloseSockets(
  params: Omit<BlockUsersParams, 'tx'>,
  deadlineAt?: number
) {
  const committedIds = new Set<string>();
  let blockedIds: string[];
  try {
    blockedIds = await blockUsers(params, ids => {
      for (const id of ids) committedIds.add(id);
    });
  } catch (error) {
    if (committedIds.size > 0) {
      await closeBlockedAccounts([...committedIds], deadlineAt);
    }
    throw error;
  }
  const unconfirmedClosures = await closeBlockedAccounts(blockedIds, deadlineAt);
  return { blockedIds, unconfirmedClosures };
}
