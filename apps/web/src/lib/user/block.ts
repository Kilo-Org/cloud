import { and, eq, isNull, notExists, sql, type SQL } from 'drizzle-orm';
import { kilocode_users, uts_web_authority_versions } from '@kilocode/db/schema';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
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
import { webAuthorityHoldEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-events';
import { evictBotInferenceTokens } from '@/lib/bot/inference-token-cache';
import { db } from '@kilocode/web-shared/lib/drizzle';
export const ACCOUNT_BLOCK_BATCH_SIZE = 1000;
export const unblockedUserCondition = sql`${isNull(kilocode_users.blocked_at)} AND ${isNull(kilocode_users.blocked_reason)}`;

export type BlockUserParams = {
  kiloUserId: string;
  reason: string;
  blockedByKiloUserId?: string | null;
  /** Run inside an existing transaction; defaults to a new transaction. */
  dbOrTx?: DrizzleTransaction;
  /**
   * Receives device sessions revoked inside a caller-owned `dbOrTx`. The caller
   * must invalidate them in the local cache after committing that transaction.
   */
  onRevokedDeviceSessions?: (sessionIds: string[]) => void;
};

async function blockHeldUser(params: BlockUsersParams & { kiloUserId: string }) {
  const idCondition = eq(kilocode_users.id, params.kiloUserId);
  const where = and(params.where, idCondition) ?? idCondition;
  const actor = userAuthorityActor(params.blockedByKiloUserId, 'access-block');
  const blockedAt = params.blockedAt ?? new Date().toISOString();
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
  return { blocked, revokedDeviceSessionIds };
}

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
  if (
    !params.dbOrTx &&
    webAuthorityHoldEnabled() &&
    (await requiresWebAuthorityHold(params.kiloUserId))
  ) {
    const { blocked, revokedDeviceSessionIds } = await blockHeldUser({
      kiloUserId: params.kiloUserId,
      where: eq(kilocode_users.id, params.kiloUserId),
      reason: params.reason,
      blockedByKiloUserId: params.blockedByKiloUserId,
    });
    if (blocked) {
      for (const sessionId of revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
      evictBotInferenceTokens({ subject: params.kiloUserId });
      await scheduleDeviceSessionRealtimeClose({ kiloUserId: params.kiloUserId });
      params.onRevokedDeviceSessions?.(revokedDeviceSessionIds);
    }
    return blocked;
  }
  const blockedIds = await blockUsers({
    where,
    reason: params.reason,
    blockedByKiloUserId: params.blockedByKiloUserId,
    tx: params.dbOrTx,
    onRevokedDeviceSessions: params.onRevokedDeviceSessions,
  });
  if (blockedIds.length > 0) evictBotInferenceTokens({ subject: params.kiloUserId });
  if (blockedIds.length > 0 && !params.dbOrTx) {
    await scheduleDeviceSessionRealtimeClose({ kiloUserId: params.kiloUserId });
  }
  return blockedIds.length > 0;
}

export type HeldBlockPlan = {
  mutation: readonly (string | number | boolean | null)[];
};

/** Applies blockUser's transition to a bounded batch and returns the ids actually blocked. */
type BlockUsersParams = {
  where: SQL;
  reason: string;
  blockedByKiloUserId?: string | null;
  /** Share the original timestamp across batches in a single admin operation. */
  blockedAt?: string;
  tx?: DrizzleTransaction;
  onRevokedDeviceSessions?: (sessionIds: string[]) => void;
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
  async function run(tx: DrizzleTransaction, where = params.where): Promise<string[]> {
    const { ids: blockedIds, revokedDeviceSessionIds: revoked } = await applyBlock(tx, {
      ...params,
      where,
    });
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

  if (params.tx) {
    const blockedIds = await run(params.tx);
    if (blockedIds.length > 0) params.onRevokedDeviceSessions?.(revokedDeviceSessionIds);
    return blockedIds;
  }

  const holdRoutingEnabled = webAuthorityHoldEnabled();
  let heldIds: string[] = [];
  let hasBulkCandidates = true;
  if (holdRoutingEnabled) {
    const candidates = await db
      .select({
        id: kilocode_users.id,
        held: sql<boolean>`COALESCE(${uts_web_authority_versions.hold_required}, false) AND NOT COALESCE(${uts_web_authority_versions.deleted}, false)`,
      })
      .from(kilocode_users)
      .leftJoin(
        uts_web_authority_versions,
        and(
          eq(uts_web_authority_versions.stream, 'user'),
          eq(uts_web_authority_versions.subject, kilocode_users.id)
        )
      )
      .where(and(params.where, unblockedUserCondition, eq(kilocode_users.is_super_admin, false)));
    heldIds = candidates.filter(candidate => candidate.held === true).map(c => c.id);
    hasBulkCandidates = candidates.some(candidate => candidate.held !== true);
  }

  const blockedIds: string[] = [];
  if (hasBulkCandidates) {
    // Exclude enrolled subjects inside the bulk write itself: a concurrent
    // enrollment must not enter the unprepared enqueueUserAuthorities batch.
    let bulkWhere = params.where;
    if (holdRoutingEnabled) {
      const bulkHoldExclusion = notExists(
        db
          .select({ subject: uts_web_authority_versions.subject })
          .from(uts_web_authority_versions)
          .where(
            and(
              eq(uts_web_authority_versions.stream, 'user'),
              eq(uts_web_authority_versions.subject, kilocode_users.id),
              eq(uts_web_authority_versions.hold_required, true),
              eq(uts_web_authority_versions.deleted, false)
            )
          )
      );
      bulkWhere = and(params.where, bulkHoldExclusion) ?? bulkHoldExclusion;
    }
    blockedIds.push(...(await withWebAuthorityWriter(tx => run(tx, bulkWhere))));
    for (const sessionId of revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
    for (const blockedId of blockedIds) evictBotInferenceTokens({ subject: blockedId });
  }

  for (const heldId of heldIds) {
    const { blocked, revokedDeviceSessionIds: heldRevoked } = await blockHeldUser({
      kiloUserId: heldId,
      where: params.where,
      reason: params.reason,
      blockedByKiloUserId: params.blockedByKiloUserId,
      blockedAt: params.blockedAt,
    });
    if (!blocked) continue;
    for (const sessionId of heldRevoked) invalidateDeviceSession(sessionId);
    evictBotInferenceTokens({ subject: heldId });
    blockedIds.push(heldId);
  }
  return blockedIds;
}

export async function runUserBlockTransaction<T>(params: {
  kiloUserId: string;
  reason: string;
  blockedByKiloUserId?: string | null;
  where?: SQL;
  blockedAt?: string;
  scheduleRealtimeClose?: boolean;
  /** Overrides the default database used for the local mutation transaction. */
  database?: typeof db;
  run: (
    tx: DrizzleTransaction,
    block: () => Promise<boolean>,
    context: {
      held: boolean;
      onRevokedDeviceSessions: (sessionIds: string[]) => void;
      /** Marks that the caller itself applied the held mutation in `tx`. */
      markMutated: () => void;
    }
  ) => Promise<T>;
  /**
   * Overrides the mutation prepared for a hold-enrolled subject, for callers
   * whose transaction may retire an already-blocked account instead of
   * applying the guarded unblocked-to-blocked transition.
   */
  planHeld?: (
    tx: DrizzleTransaction,
    defaultPlan: () => Promise<HeldBlockPlan | null>
  ) => Promise<HeldBlockPlan | null>;
}): Promise<{ didBlock: boolean; value: T }> {
  assertNotReservedBlockReason(params.reason);
  const idCondition = eq(kilocode_users.id, params.kiloUserId);
  const where = params.where ? (and(params.where, idCondition) ?? idCondition) : idCondition;
  const blockedAt = params.blockedAt ?? new Date().toISOString();
  const actor = userAuthorityActor(params.blockedByKiloUserId, 'access-block');
  const effects = [{ kind: 'revoke', body: { actor, reason: 'access_block' } }] as const;
  const defaultPlan = async (tx: DrizzleTransaction): Promise<HeldBlockPlan | null> => {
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
        }
      : null;
  };

  let didBlock = false;
  let value: T;
  let revokedDeviceSessionIds: string[] = [];
  if (
    webAuthorityHoldEnabled() &&
    (await requiresWebAuthorityHold(params.kiloUserId, params.database))
  ) {
    const result = await runHeldWebAuthorityMutation<{
      didBlock: boolean;
      value: T;
      revokedDeviceSessionIds: string[];
    }>({
      subject: params.kiloUserId,
      async plan(tx) {
        const plan = params.planHeld
          ? await params.planHeld(tx, () => defaultPlan(tx))
          : await defaultPlan(tx);
        return plan ? { mutation: plan.mutation, effects } : null;
      },
      async apply(tx) {
        let attemptDidBlock = false;
        let attemptBlocked = false;
        let attemptMutated = false;
        const attemptRevokedDeviceSessionIds: string[] = [];
        const context = {
          held: true,
          onRevokedDeviceSessions: (sessionIds: string[]) => {
            attemptRevokedDeviceSessionIds.push(...sessionIds);
          },
          markMutated: () => {
            attemptMutated = true;
          },
        };
        const block = async () => {
          const { ids, revokedDeviceSessionIds: revoked } = await applyBlock(tx, {
            where,
            reason: params.reason,
            blockedByKiloUserId: params.blockedByKiloUserId,
            blockedAt,
          });
          context.onRevokedDeviceSessions(revoked);
          const transitioned = ids.length > 0;
          if (transitioned) {
            attemptDidBlock = true;
            attemptBlocked = true;
            attemptMutated = true;
          }
          return attemptBlocked;
        };
        const applied = await params.run(tx, block, context);
        return {
          value: {
            didBlock: attemptDidBlock,
            value: applied,
            revokedDeviceSessionIds: attemptRevokedDeviceSessionIds,
          },
          effects: attemptMutated ? effects : [],
        };
      },
    });
    if (result) {
      didBlock = result.didBlock;
      value = result.value;
      revokedDeviceSessionIds = result.revokedDeviceSessionIds;
    } else {
      const fallback = await withWebAuthorityWriter(
        async tx => {
          const attemptRevokedDeviceSessionIds: string[] = [];
          const context = {
            held: false,
            onRevokedDeviceSessions: (sessionIds: string[]) => {
              attemptRevokedDeviceSessionIds.push(...sessionIds);
            },
            markMutated: () => {},
          };
          const block = async () => {
            const [eligible] = await tx
              .select({ id: kilocode_users.id })
              .from(kilocode_users)
              .where(and(where, unblockedUserCondition, eq(kilocode_users.is_super_admin, false)))
              .for('update');
            if (eligible) throw new WebAuthorityHoldUnavailable();
            return false;
          };
          const applied = await params.run(tx, block, context);
          return { value: applied, revokedDeviceSessionIds: attemptRevokedDeviceSessionIds };
        },
        { database: params.database }
      );
      value = fallback.value;
      revokedDeviceSessionIds = fallback.revokedDeviceSessionIds;
    }
  } else {
    const outcome = await withWebAuthorityWriter(
      async tx => {
        let attemptDidBlock = false;
        let attemptBlocked = false;
        const attemptRevokedDeviceSessionIds: string[] = [];
        const context = {
          held: false,
          onRevokedDeviceSessions: (sessionIds: string[]) => {
            attemptRevokedDeviceSessionIds.push(...sessionIds);
          },
          markMutated: () => {},
        };
        const block = async () => {
          const ids = await blockUsers({
            where,
            reason: params.reason,
            blockedByKiloUserId: params.blockedByKiloUserId,
            blockedAt,
            tx,
            onRevokedDeviceSessions: context.onRevokedDeviceSessions,
          });
          const transitioned = ids.length > 0;
          if (transitioned) {
            attemptDidBlock = true;
            attemptBlocked = true;
          }
          return attemptBlocked;
        };
        const applied = await params.run(tx, block, context);
        return {
          didBlock: attemptDidBlock,
          value: applied,
          revokedDeviceSessionIds: attemptRevokedDeviceSessionIds,
        };
      },
      { database: params.database }
    );
    didBlock = outcome.didBlock;
    value = outcome.value;
    revokedDeviceSessionIds = outcome.revokedDeviceSessionIds;
  }

  for (const sessionId of revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
  if (didBlock || revokedDeviceSessionIds.length > 0) {
    evictBotInferenceTokens({ subject: params.kiloUserId });
  }
  if (didBlock && params.scheduleRealtimeClose !== false) {
    await scheduleDeviceSessionRealtimeClose({ kiloUserId: params.kiloUserId });
  }
  return { didBlock, value };
}

export async function blockUsersAndCloseSockets(
  params: Omit<BlockUsersParams, 'tx'>,
  deadlineAt?: number
) {
  const blockedIds = await blockUsers(params);
  const unconfirmedClosures = await closeBlockedAccounts(blockedIds, deadlineAt);
  return { blockedIds, unconfirmedClosures };
}
