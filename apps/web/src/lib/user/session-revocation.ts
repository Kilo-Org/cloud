import { sql, type SQL } from 'drizzle-orm';
import type { db, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

type PasskeyProofScope = 'unconsumed' | 'all';

/**
 * Builds the CTE list that deletes legacy push and activity delivery tokens for the
 * given user ids. Legacy rows deliver without a UTS grant-liveness check, so every
 * path that revokes delivery authority must remove them. UTS-stamped rows
 * (`uts_sid IS NOT NULL`) and UTS-grant-bound widget rows (`grant_id IS NOT NULL`)
 * are owned by UTS and are left untouched. Retired widget rows
 * (`retired_at IS NOT NULL`) are also kept: they carry the per-installation
 * operation sequence that orders delayed registration operations.
 */
export function legacyDeliveryTokenCleanupCtes(userIds: SQL): SQL {
  return sql`
    deleted_legacy_push_tokens AS (
      DELETE FROM user_push_tokens
      WHERE user_id IN (${userIds}) AND uts_sid IS NULL
      RETURNING id
    ),
    deleted_legacy_activity_tokens AS (
      DELETE FROM user_activity_tokens
      WHERE user_id IN (${userIds})
        AND uts_sid IS NULL
        AND grant_id IS NULL
        AND retired_at IS NULL
      RETURNING id
    )
  `;
}

/**
 * Builds the CTE list that deletes passkey ceremony/proof rows bound to the given
 * user ids. This is the single source of truth for the ceremony/proof table set:
 * every path that removes passkey authority must clear all of these tables.
 *
 * Open challenges and continuations are always deleted. Tickets and management
 * authorizations are restricted to unconsumed rows for session revocation, while
 * passkey deletion removes every row for the user.
 */
function passkeyCeremonyCleanupCtes(userIds: SQL, proofScope: PasskeyProofScope): SQL {
  const proofFilter = proofScope === 'unconsumed' ? sql` AND consumed_at IS NULL` : sql``;
  return sql`
    deleted_challenges AS (
      DELETE FROM passkey_challenges
      WHERE kilo_user_id IN (${userIds}) AND consumed_at IS NULL
      RETURNING id
    ),
    deleted_sign_in_tickets AS (
      DELETE FROM passkey_sign_in_tickets
      WHERE kilo_user_id IN (${userIds})${proofFilter}
      RETURNING id
    ),
    deleted_management_authorizations AS (
      DELETE FROM passkey_management_authorizations
      WHERE kilo_user_id IN (${userIds})${proofFilter}
      RETURNING id
    ),
    deleted_continuations AS (
      DELETE FROM web_browser_continuations
      WHERE user_id IN (${userIds})
      RETURNING proof_hash
    )
  `;
}

/**
 * Revokes live sessions for one user or a batch, other than the pepper-bound
 * browser and API credentials: step-up proofs, pending or approved device
 * authorization requests, device sessions with their unconsumed refresh tokens,
 * native attested keys, unconsumed app-shell hand-off tokens, and the passkey
 * ceremony/proof rows bound to those users. Run it inside the caller's
 * transaction.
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
  const userIdList = sql.join(
    userIds.map(id => sql`${id}`),
    sql`, `
  );
  const ceremonyCleanup = passkeyCeremonyCleanupCtes(userIdList, 'unconsumed');
  const legacyDeliveryCleanup = legacyDeliveryTokenCleanupCtes(userIdList);

  const result = await tx.execute(sql`
    WITH
      revoked_proofs AS (
        UPDATE session_step_up_proofs
        SET revoked_at = now(), revoked_reason = ${reasons.stepUp}
        WHERE kilo_user_id IN (${userIdList}) AND revoked_at IS NULL
        RETURNING id
      ),
      denied_auth_requests AS (
        UPDATE device_auth_requests
        SET status = 'denied', updated_at = now()
        WHERE kilo_user_id IN (${userIdList})
          AND status IN ('pending', 'approved')
        RETURNING id
      ),
      revoked_sessions AS (
        UPDATE device_sessions
        SET revoked_at = now(), revoked_reason = ${reasons.deviceSession}
        WHERE kilo_user_id IN (${userIdList}) AND revoked_at IS NULL
        RETURNING id
      ),
      deleted_refresh_tokens AS (
        DELETE FROM device_refresh_tokens
        WHERE device_session_id IN (
          SELECT id FROM device_sessions WHERE kilo_user_id IN (${userIdList})
        )
          AND consumed_at IS NULL
        RETURNING token_hash
      ),
      deleted_native_keys AS (
        DELETE FROM native_attested_keys
        WHERE kilo_user_id IN (${userIdList})
        RETURNING key_id
      ),
      deleted_handoff_tokens AS (
        DELETE FROM app_shell_handoff_tokens
        WHERE kilo_user_id IN (${userIdList}) AND consumed_at IS NULL
        RETURNING id
      ),
      ${legacyDeliveryCleanup},
      ${ceremonyCleanup}
    SELECT id FROM revoked_sessions
  `);

  return (result.rows as Array<{ id: string }>).map(row => row.id);
}

/**
 * How UTS learns that a user's passkeys are gone: the caller's own authority effect removes every
 * passkey in UTS, so this delete queues nothing itself.
 */
export type PasskeyRemovalAuthority = {
  kind: 'covered';
  by: 'credential-reset' | 'workos-relink' | 'account-deleted';
};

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
  _authority: PasskeyRemovalAuthority
): Promise<number> {
  // oxlint-disable-next-line drizzle/credential-delete-owner -- the caller's PasskeyRemovalAuthority effect
  const removed = await tx.execute(sql`
    DELETE FROM passkey_credentials
    WHERE kilo_user_id = ${kiloUserId}
    RETURNING credential_id
  `);
  // The credential delete blocks on the row lock an in-flight passkey assertion holds until it
  // mints its sign-in ticket. Deleting the ceremonies in a second statement gives them a fresh
  // snapshot, so that ticket is still removed with the credential.
  const ceremonyCleanup = passkeyCeremonyCleanupCtes(sql`${kiloUserId}`, 'all');
  await tx.execute(sql`
    WITH
      ${ceremonyCleanup}
    SELECT 1
  `);

  return (removed.rows as Array<{ credential_id: string }>).length;
}
