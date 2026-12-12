import type { UtsEnvironment, UtsRecoveryClearRefusal } from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import { IdentityStoreError, type IdentityStore } from '../db/client';
import { StatementFeedEntriesSchema, type FeedEntry } from '../revocation/entries';

/**
 * What one quarantine clear answered: the feed entry the routine wrote (or the live one a repeat
 * found), a clean refusal, or the wake-up an operator waits out.
 */
export type ClearCredentialRecoveryOutcome =
  | { status: 'cleared'; entries: FeedEntry[]; replayed: boolean }
  | { status: 'refused'; error: UtsRecoveryClearRefusal }
  | { status: 'block_too_recent'; retryAfterSeconds: number };

/**
 * The SQLSTATE constraint each refusal names, so the route can answer a clean status without
 * reading a message. The routine raises every one of them itself; anything else stays a failure.
 */
const REFUSALS: Readonly<Record<string, UtsRecoveryClearRefusal>> = {
  credential_recovery_not_required: 'not_quarantined',
  credential_recovery_no_account: 'unknown_subject',
  credential_recovery_hold_active: 'hold_active',
  credential_recovery_mailbox_pending: 'mailbox_pending',
  credential_recovery_stale_version: 'stale_version',
  credential_recovery_operation_conflict: 'operation_conflict',
};

/** One row the routine answers: a feed entry, or the replay marker that carries the flag alone. */
type StatementRow = {
  kind: string;
  id: string | null;
  revoked_before: string | null;
  revoked_at: number | null;
  expires_at: number | null;
  replayed: boolean;
};

/** The block's own 60-second floor, as `uts.clear_credential_recovery` enforces it. */
const BLOCK_FLOOR_RETRY_SECONDS = 60;

/**
 * Clears one account's credential-recovery quarantine through
 * `uts.clear_credential_recovery` (0051, re-created in 0058), the `uts_owner`-owned definer routine
 * that writes the operation receipt, the audit row naming the operator and that account, the
 * account's own `unblocked_account` feed entry and the account update in one statement.
 *
 * A repeat of an operation id whose account another quarantine holds again is a terminal
 * `operation_conflict`, never a receipt-key collision, and it leaves the newer quarantine in place.
 *
 * This must run on the operator connection (`IDENTITY_STORE_OPERATOR`, logins
 * `uts_kid_revoker_a`/`_b` inheriting the `uts_kid_revoker` capability role — never `uts_owner`,
 * which is NOLOGIN). That role holds EXECUTE on this routine and the emergency key removal, and no
 * table privilege at all, so the app login cannot clear a quarantine either directly or through
 * the routine.
 */
export async function clearCredentialRecovery(
  store: IdentityStore,
  input: {
    environment: UtsEnvironment;
    subject: string;
    operationId: string;
    /** The app's authority version for the account; the write's own floor, never fabricated. */
    sourceVersion: number;
    /** The approving operator: the audit row's actor. */
    accountId: string;
    /** The live browser session that proved that operator's step-up. */
    sessionId: string;
  }
): Promise<ClearCredentialRecoveryOutcome> {
  let rows: StatementRow[];
  try {
    ({ rows } = await store.transaction(tx =>
      tx.execute<StatementRow>(sql`
        select kind, id, revoked_before, revoked_at, expires_at, replayed
        from uts.clear_credential_recovery(
          ${input.environment},
          ${input.subject},
          ${input.operationId}::uuid,
          ${input.sourceVersion}::bigint,
          ${input.accountId},
          ${input.sessionId}
        )
      `)
    ));
  } catch (error) {
    if (!(error instanceof IdentityStoreError)) throw error;
    const refused = REFUSALS[error.constraint ?? ''];
    if (refused !== undefined) return { status: 'refused', error: refused };
    if (error.constraint === 'credential_recovery_block_too_recent') {
      return { status: 'block_too_recent', retryAfterSeconds: BLOCK_FLOOR_RETRY_SECONDS };
    }
    throw error;
  }
  // A replay with no live feed entry answers one marker row with a null id; the flag is the
  // answer, and only the real entry rows are parsed as feed entries.
  const entries = StatementFeedEntriesSchema.parse(
    rows.filter(row => row.id !== null).map(({ replayed: _replayed, ...entry }) => entry)
  );
  return { status: 'cleared', entries, replayed: rows[0]?.replayed === true };
}
