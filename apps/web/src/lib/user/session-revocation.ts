import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import {
  app_shell_handoff_tokens,
  device_auth_requests,
  device_refresh_tokens,
  device_sessions,
  native_attested_keys,
  passkey_challenges,
  passkey_credentials,
  passkey_management_authorizations,
  passkey_sign_in_tickets,
  web_browser_continuations,
} from '@kilocode/db/schema';
import type { db, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { revokeStepUpProofs } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  credentialRemovalAuthorityEvent,
  enqueueUserAuthority,
  webAuthorityEnabled,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

/**
 * Revokes live sessions for one user or a batch, other than the pepper-bound
 * browser and API credentials: step-up proofs, pending or approved device
 * authorization requests, device sessions with their unconsumed refresh tokens,
 * native attested keys, and unconsumed app-shell hand-off tokens. Run it inside
 * the caller's transaction.
 *
 * Returns the ids of the device sessions it revoked, so the caller can drop
 * them from this instance's device-session cache after commit.
 */
export async function revokeUserSessions(
  tx: typeof db | DrizzleTransaction,
  users: string | readonly string[],
  reasons: { stepUp: string; deviceSession: string }
): Promise<string[]> {
  const userIds = typeof users === 'string' ? [users] : users;
  if (userIds.length === 0) return [];
  await revokeStepUpProofs(users, reasons.stepUp, tx);

  await tx
    .update(device_auth_requests)
    .set({ status: 'denied' })
    .where(
      and(
        inArray(device_auth_requests.kilo_user_id, userIds),
        or(eq(device_auth_requests.status, 'pending'), eq(device_auth_requests.status, 'approved'))
      )
    );

  const revokedSessions = await tx
    .update(device_sessions)
    .set({ revoked_at: new Date().toISOString(), revoked_reason: reasons.deviceSession })
    .where(and(inArray(device_sessions.kilo_user_id, userIds), isNull(device_sessions.revoked_at)))
    .returning({ id: device_sessions.id });

  await tx
    .delete(device_refresh_tokens)
    .where(
      and(
        inArray(
          device_refresh_tokens.device_session_id,
          tx
            .select({ id: device_sessions.id })
            .from(device_sessions)
            .where(inArray(device_sessions.kilo_user_id, userIds))
        ),
        isNull(device_refresh_tokens.consumed_at)
      )
    );

  await tx.delete(native_attested_keys).where(inArray(native_attested_keys.kilo_user_id, userIds));

  await tx
    .delete(app_shell_handoff_tokens)
    .where(
      and(
        inArray(app_shell_handoff_tokens.kilo_user_id, userIds),
        isNull(app_shell_handoff_tokens.consumed_at)
      )
    );

  // Scoped passkey reauth continuations bound to this account die with its
  // sessions: a pre-revocation continuation must not publish authority after.
  await tx
    .delete(web_browser_continuations)
    .where(inArray(web_browser_continuations.user_id, userIds));

  // Derived passkey proofs die with the sessions too: an unconsumed sign-in
  // ticket or management authorization minted before this revocation must
  // not redeem after it.
  await tx
    .delete(passkey_sign_in_tickets)
    .where(
      and(
        inArray(passkey_sign_in_tickets.kilo_user_id, userIds),
        isNull(passkey_sign_in_tickets.consumed_at)
      )
    );
  await tx
    .delete(passkey_management_authorizations)
    .where(
      and(
        inArray(passkey_management_authorizations.kilo_user_id, userIds),
        isNull(passkey_management_authorizations.consumed_at)
      )
    );

  return revokedSessions.map(row => row.id);
}

/**
 * How UTS learns that a user's passkeys are gone: the call emits one `credential-removal` per
 * passkey, or the caller's own authority effect already removes every passkey in UTS.
 */
export type PasskeyRemovalAuthority =
  | { kind: 'emit'; actor: string }
  | { kind: 'covered'; by: 'credential-reset' | 'workos-relink' | 'account-deleted' };

/**
 * Deletes a user's passkeys and every passkey ceremony still bound to them.
 *
 * Open challenges are dropped so a pending registration or authentication
 * cannot complete. Usernameless challenges (`kilo_user_id IS NULL`) are not
 * attributable to the user; the device-auth cleanup cron removes them once
 * they expire. A sign-in ticket is a live proof that a passkey assertion
 * verified, so every ticket naming the user is deleted with the credentials.
 */
export async function deleteUserPasskeys(
  tx: DrizzleTransaction,
  kiloUserId: string,
  authority: PasskeyRemovalAuthority
): Promise<number> {
  const removed = await tx
    .delete(passkey_credentials)
    .where(eq(passkey_credentials.kilo_user_id, kiloUserId))
    .returning({ credential_id: passkey_credentials.credential_id });
  await tx
    .delete(passkey_challenges)
    .where(
      and(eq(passkey_challenges.kilo_user_id, kiloUserId), isNull(passkey_challenges.consumed_at))
    );
  await tx
    .delete(passkey_sign_in_tickets)
    .where(eq(passkey_sign_in_tickets.kilo_user_id, kiloUserId));
  await tx
    .delete(passkey_management_authorizations)
    .where(eq(passkey_management_authorizations.kilo_user_id, kiloUserId));
  await tx
    .delete(web_browser_continuations)
    .where(eq(web_browser_continuations.user_id, kiloUserId));
  if (authority.kind === 'emit' && webAuthorityEnabled()) {
    await enqueueUserAuthority(
      tx,
      kiloUserId,
      ...removed.map(({ credential_id }) =>
        credentialRemovalAuthorityEvent({ kind: 'passkey', credential_id }, authority.actor)
      )
    );
  }
  return removed.length;
}
