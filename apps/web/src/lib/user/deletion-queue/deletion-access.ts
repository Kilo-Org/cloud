import { randomUUID } from 'crypto';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  device_auth_requests,
  device_refresh_tokens,
  device_sessions,
  internal_read_proxy_revocations,
  kilocode_users,
  native_attested_keys,
} from '@kilocode/db/schema';
import { createDeletionInProgressBlockedReason } from '@kilocode/db/user-soft-delete';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { revokeStepUpProofs } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  captureDeletedUserAuthority,
  userAuthorityActor,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

export function accountDeletedAuthorityEvent(actorId: string | null) {
  return {
    kind: 'revoke',
    body: { actor: userAuthorityActor(actorId, 'account-deletion'), reason: 'account_deleted' },
  } as const;
}

export async function disableUserAccessForDeletion(
  tx: DrizzleTransaction,
  params: {
    userId: string;
    requestedByKiloUserId: string | null;
    nowIso: string;
    prepared?: boolean;
  }
): Promise<void> {
  const [updated] = await tx
    .update(kilocode_users)
    .set({
      blocked_reason: createDeletionInProgressBlockedReason(new Date(params.nowIso)),
      blocked_at: params.nowIso,
      blocked_by_kilo_user_id: params.requestedByKiloUserId,
      api_token_pepper: randomUUID(),
      web_session_pepper: randomUUID(),
      internal_read_proxy_generation: sql`${kilocode_users.internal_read_proxy_generation} + 1`,
    })
    .where(eq(kilocode_users.id, params.userId))
    .returning({
      canUseReadProxy: kilocode_users.can_use_internal_read_proxy,
      generation: kilocode_users.internal_read_proxy_generation,
    });

  if (updated && (updated.canUseReadProxy || updated.generation > 2)) {
    await tx.insert(internal_read_proxy_revocations).values({
      user_id: params.userId,
      target_generation: updated.generation,
      reason: 'account_deleted',
    });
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
  if (!params.prepared) {
    await captureDeletedUserAuthority(
      tx,
      params.userId,
      accountDeletedAuthorityEvent(params.requestedByKiloUserId).body.actor
    );
  }
}
