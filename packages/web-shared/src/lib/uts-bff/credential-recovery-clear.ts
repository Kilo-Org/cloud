import 'server-only';
import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import {
  kilocode_users,
  uts_account_import_outbox as importOutbox,
  uts_web_authority_intents,
  uts_web_authority_outbox as authorityOutbox,
} from '@kilocode/db/schema';
import {
  hasPendingDeletionRequest,
  isBlockedAccount,
} from '@kilocode/web-shared/lib/user/account-status';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  advanceUserAuthorityVersion,
  enqueueUserAuthorityAllowHeld,
  readUserAuthorityVersion,
  withWebAuthorityWriter,
} from './web-authority-outbox';

/**
 * Deletes a committed `recovery_required` hold intent for the subject, and fails closed when any
 * other intent (for example a prepared custody row) remains.
 */
async function clearQuarantinedRecoveryIntents(
  tx: DrizzleTransaction,
  subject: string
): Promise<boolean> {
  const [intent] = await tx
    .select({
      phase: uts_web_authority_intents.phase,
      recovery_required: uts_web_authority_intents.recovery_required,
    })
    .from(uts_web_authority_intents)
    .where(eq(uts_web_authority_intents.subject, subject))
    .for('update');
  if (intent === undefined) return false;
  if (intent.phase !== 'committed' || !intent.recovery_required) {
    throw new Error('Unresolved Web authority intent blocks credential recovery clear');
  }
  await tx
    .delete(uts_web_authority_intents)
    .where(
      and(
        eq(uts_web_authority_intents.subject, subject),
        eq(uts_web_authority_intents.phase, 'committed'),
        eq(uts_web_authority_intents.recovery_required, true)
      )
    );
  return true;
}

/** Removes the dead `credential_recovery_required` events of one subject. */
async function deleteDeadRecoveryEvents(tx: DrizzleTransaction, subject: string): Promise<void> {
  await tx
    .delete(authorityOutbox)
    .where(
      and(
        eq(authorityOutbox.stream, 'user'),
        eq(authorityOutbox.subject, subject),
        eq(authorityOutbox.dead_reason, 'credential_recovery_required')
      )
    );
}

/**
 * The Web half of a credential-recovery clear, run once UTS confirmed the account's quarantine is
 * gone. The mirror can be stuck in two places, and both hold the account out of every later
 * import until they are repaired:
 *
 * - `web_uts_authority.uts_web_authority_outbox` keeps the authority events UTS refused with
 *   `credential_recovery_required` as dead rows. They can never apply, and each one holds its
 *   `(stream, subject, source_version)` key against the next event at that version, so they go.
 * - `web_uts_import.uts_account_import_outbox` keeps the account's import row as `conflict` or
 *   `refused`. `admitUtsImportPage` reopens `refused` rows on its own but never `conflict`, and a
 *   row whose `source_version` is ahead of the live snapshot reads as stale, so the row is reset to
 *   `pending` under the version this transaction publishes.
 *
 * Both happen in one transaction with the authority-version bump, so the next drain tick imports
 * the account under the new version and the account is never left with a dead event and no import.
 *
 * A first clear always repairs: a claimed import in flight is reset too, so it cannot settle as
 * `conflict` after the clear. A replay repairs only the rows it finds, and is a no-op only once no
 * dead event, no `conflict`/`refused` import and no claimed `pending` import remain.
 *
 * The user row is locked and re-checked inside the transaction. A Web access block that committed
 * while UTS was clearing is re-enforced with one `access_block` revoke, which is reversible. A
 * deletion request the user has not confirmed is never sent to UTS: `account_deleted` tombstones
 * the account there, so only the dead events go and the import is left as it stands.
 * Returns the authority version, or null when the mirror holds no row for the subject.
 */
export async function clearUtsAccountRecoveryInWeb(
  subject: string,
  { replayed }: { replayed: boolean }
): Promise<number | null> {
  return withWebAuthorityWriter(async tx => {
    const [account] = await tx
      .select({
        blocked_at: kilocode_users.blocked_at,
        blocked_reason: kilocode_users.blocked_reason,
        account_deletion_requested_at: kilocode_users.account_deletion_requested_at,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, subject))
      .for('update');
    const blocked = account !== undefined && isBlockedAccount(account);
    const deletionPending = account !== undefined && hasPendingDeletionRequest(account);
    // A deletion confirmation the user has not answered yet must never reach UTS as a deletion:
    // `account_deleted` tombstones the account there. Only the addressless dead events go, and the
    // import is left exactly as it stands.
    if (deletionPending && !blocked) {
      await clearQuarantinedRecoveryIntents(tx, subject);
      await deleteDeadRecoveryEvents(tx, subject);
      return (await readUserAuthorityVersion(tx, subject))?.version ?? null;
    }
    // A first clear always repairs; only a replay pays to see whether anything is left to fix.
    let dead: { operationId: string } | undefined = undefined;
    let stuckOrClaimed: { subjectKey: string } | undefined = undefined;
    let quarantinedIntent = false;
    if (replayed) {
      quarantinedIntent = await clearQuarantinedRecoveryIntents(tx, subject);
      [dead] = await tx
        .select({ operationId: authorityOutbox.operation_id })
        .from(authorityOutbox)
        .where(
          and(
            eq(authorityOutbox.stream, 'user'),
            eq(authorityOutbox.subject, subject),
            eq(authorityOutbox.dead_reason, 'credential_recovery_required')
          )
        )
        .limit(1);
      // One query answers both stuck states: an import left as `conflict`/`refused`, or one a
      // tick still holds as a claim.
      [stuckOrClaimed] = await tx
        .select({ subjectKey: importOutbox.subject_key })
        .from(importOutbox)
        .where(
          and(
            eq(importOutbox.user_id, subject),
            or(
              inArray(importOutbox.status, ['conflict', 'refused']),
              isNotNull(importOutbox.claim_id)
            )
          )
        )
        .limit(1);
      if (dead === undefined && stuckOrClaimed === undefined && !quarantinedIntent && !blocked) {
        return (await readUserAuthorityVersion(tx, subject))?.version ?? null;
      }
    }
    let version: number | null = null;
    if (!replayed || dead !== undefined || stuckOrClaimed !== undefined || quarantinedIntent) {
      await clearQuarantinedRecoveryIntents(tx, subject);
      await deleteDeadRecoveryEvents(tx, subject);
      // The bump also marks the account's copy pending at the new version; the reset below then
      // reopens the rows that bump cannot (a `conflict` row, or one already at a later version)
      // and clears the claim of an import still in flight, so it cannot settle as `conflict`.
      await advanceUserAuthorityVersion(tx, subject, { allowHeld: true });
      version = (await readUserAuthorityVersion(tx, subject))?.version ?? null;
      await tx
        .update(importOutbox)
        .set({
          status: 'pending',
          attempts: 0,
          last_outcome: null,
          available_at: sql`now()`,
          claim_id: null,
          signaled_during_claim: false,
          ...(version === null ? {} : { source_version: version }),
        })
        .where(
          and(
            eq(importOutbox.user_id, subject),
            inArray(importOutbox.status, ['pending', 'conflict', 'refused'])
          )
        );
    }
    // A Web access block that committed while UTS was clearing is re-enforced: its own revoke was
    // written against the pre-clear version, which the clear has now overtaken. `access_block` is
    // reversible; a deletion is never inferred here.
    if (blocked) {
      await enqueueUserAuthorityAllowHeld(tx, subject, {
        kind: 'revoke',
        body: { actor: 'system:credential-recovery-clear', reason: 'access_block' },
      });
      return (await readUserAuthorityVersion(tx, subject))?.version ?? null;
    }
    // The repair branch already read the version this transaction published.
    return version;
  });
}
