import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db/schema';
import { createDeletionInProgressBlockedReason } from '@kilocode/db/user-soft-delete';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { invalidateOpenAiChatGptConnectorCache } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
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
import { revokeUserSessions } from '../session-revocation';
import { evictBotInferenceTokens } from '@/lib/bot/inference-token-cache';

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
  const revokedDeviceSessionIds = await revokeUserSessions(tx, params.userId, {
    stepUp: 'deletion',
    deviceSession: 'user_deletion',
  });
  if (!params.prepared) {
    await captureDeletedUserAuthority(
      tx,
      params.userId,
      accountDeletedAuthorityEvent(params.requestedByKiloUserId).body.actor
    );
  }
  return () => {
    for (const sessionId of revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
    invalidateOpenAiChatGptConnectorCache(params.userId);
    evictBotInferenceTokens({ subject: params.userId });
  };
}
