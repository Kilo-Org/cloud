import { randomUUID } from 'crypto';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  device_auth_requests,
  device_refresh_tokens,
  device_sessions,
  kilocode_users,
  native_attested_keys,
} from '@kilocode/db/schema';
import { createDeletionInProgressBlockedReason } from '@kilocode/db/user-soft-delete';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { invalidateOpenAiChatGptConnectorCache } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import { revokeStepUpProofs } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  reserveBlockedOpenAiIdentities,
  type PreparedOpenAiIdentityHasher,
} from '../blocked-openai-identities';
import {
  captureDeletedUserAuthority,
  revokeInternalReadProxyForSubjects,
  userAuthorityActor,
  webAuthorityEnabled,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { legacyDeliveryTokenCleanupCtes } from '../session-revocation';

export function accountDeletedAuthorityEvent(actorId: string | null) {
  return {
    kind: 'revoke',
    body: { actor: userAuthorityActor(actorId, 'account-deletion'), reason: 'account_deleted' },
  } as const;
}

/**
 * Runs after the caller commits the transaction. Invalidation inside the
 * transaction would let a concurrent connector lookup read the pre-commit
 * account row and repopulate the cache after the generation was already bumped.
 */
export type PostCommitInvalidation = () => void;

export async function disableUserAccessForDeletion(
  tx: DrizzleTransaction,
  params: {
    userId: string;
    requestedByKiloUserId: string | null;
    nowIso: string;
    prepared?: boolean;
    hashOpenAiIdentity?: PreparedOpenAiIdentityHasher | null;
  }
): Promise<PostCommitInvalidation> {
  const [user] = await tx
    .select({
      id: kilocode_users.id,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, params.userId))
    .for('update');
  if (user) await reserveBlockedOpenAiIdentities(tx, user, params.hashOpenAiIdentity ?? null);

  await tx
    .update(kilocode_users)
    .set({
      blocked_reason: createDeletionInProgressBlockedReason(new Date(params.nowIso)),
      blocked_at: params.nowIso,
      blocked_by_kilo_user_id: params.requestedByKiloUserId,
      api_token_pepper: randomUUID(),
      web_session_pepper: randomUUID(),
    })
    .where(eq(kilocode_users.id, params.userId));

  if (!webAuthorityEnabled()) {
    await revokeInternalReadProxyForSubjects(tx, [params.userId], 'account_deleted');
  }
  await revokeStepUpProofs(params.userId, 'deletion', tx);

  await tx
    .update(device_auth_requests)
    .set({ status: 'denied' })
    .where(
      and(
        eq(device_auth_requests.kilo_user_id, params.userId),
        or(eq(device_auth_requests.status, 'pending'), eq(device_auth_requests.status, 'approved'))
      )
    );

  await tx
    .update(device_sessions)
    .set({ revoked_at: params.nowIso, revoked_reason: 'user_deletion' })
    .where(
      and(eq(device_sessions.kilo_user_id, params.userId), isNull(device_sessions.revoked_at))
    );

  await tx
    .delete(device_refresh_tokens)
    .where(
      and(
        inArray(
          device_refresh_tokens.device_session_id,
          tx
            .select({ id: device_sessions.id })
            .from(device_sessions)
            .where(eq(device_sessions.kilo_user_id, params.userId))
        ),
        isNull(device_refresh_tokens.consumed_at)
      )
    );

  await tx.delete(native_attested_keys).where(eq(native_attested_keys.kilo_user_id, params.userId));
  await tx.execute(sql`
    WITH
      ${legacyDeliveryTokenCleanupCtes(sql`${params.userId}`)}
    SELECT 1
  `);
  if (!params.prepared) {
    await captureDeletedUserAuthority(
      tx,
      params.userId,
      accountDeletedAuthorityEvent(params.requestedByKiloUserId).body.actor
    );
  }
  return () => invalidateOpenAiChatGptConnectorCache(params.userId);
}
