import 'server-only';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  uts_account_import_outbox as importOutbox,
  uts_web_authority_outbox as authorityOutbox,
} from '@kilocode/db/schema';
import {
  advanceUserAuthorityVersion,
  readUserAuthorityVersion,
  withWebAuthorityWriter,
} from './web-authority-outbox';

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
 * A replay is a no-op: once no dead event and no `conflict`/`refused` import remain, the current
 * version is answered without advancing it again or re-scheduling an already pending import.
 * Returns the authority version, or null when the mirror holds no row for the subject.
 */
export async function clearUtsAccountRecoveryInWeb(subject: string): Promise<number | null> {
  return withWebAuthorityWriter(async tx => {
    const [dead] = await tx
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
    const [stuck] = await tx
      .select({ subjectKey: importOutbox.subject_key })
      .from(importOutbox)
      .where(
        and(
          eq(importOutbox.user_id, subject),
          inArray(importOutbox.status, ['conflict', 'refused'])
        )
      )
      .limit(1);
    if (dead === undefined && stuck === undefined) {
      return (await readUserAuthorityVersion(tx, subject))?.version ?? null;
    }
    await tx
      .delete(authorityOutbox)
      .where(
        and(
          eq(authorityOutbox.stream, 'user'),
          eq(authorityOutbox.subject, subject),
          eq(authorityOutbox.dead_reason, 'credential_recovery_required')
        )
      );
    // The bump also marks the account's copy pending at the new version; the reset below then
    // reopens the rows that bump cannot (a `conflict` row, or one already at a later version).
    await advanceUserAuthorityVersion(tx, subject);
    const version = (await readUserAuthorityVersion(tx, subject))?.version ?? null;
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
          inArray(importOutbox.status, ['conflict', 'refused'])
        )
      );
    return version;
  });
}
