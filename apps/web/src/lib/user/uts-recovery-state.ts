import { and, eq, sql } from 'drizzle-orm';
import {
  uts_account_import_outbox,
  uts_web_authority_intents,
  uts_web_authority_outbox,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';

/**
 * How UTS last answered this account on credential recovery, as the Web saw it.
 *
 * - `quarantined`: UTS refused an authority effect on the existing account and dead-lettered it,
 *   or committed a recovery-required authority hold, which it does only while the account sits
 *   in the credential-recovery quarantine.
 * - `import_refused`: only the account import settled on `credential_recovery_required`. UTS
 *   also answers that for a pending mailbox move or an absent-account removal fence, so the
 *   account may or may not be quarantined.
 */
export type UtsRecoveryState = 'quarantined' | 'import_refused' | 'none';

export async function utsRecoveryState(userId: string): Promise<UtsRecoveryState> {
  const deadAuthorityEvent = db
    .select({ one: sql`1` })
    .from(uts_web_authority_outbox)
    .where(
      and(
        eq(uts_web_authority_outbox.stream, 'user'),
        eq(uts_web_authority_outbox.subject, userId),
        eq(uts_web_authority_outbox.dead_reason, 'credential_recovery_required')
      )
    );
  const refusedImport = db
    .select({ one: sql`1` })
    .from(uts_account_import_outbox)
    .where(
      and(
        eq(uts_account_import_outbox.user_id, userId),
        eq(uts_account_import_outbox.status, 'conflict'),
        eq(uts_account_import_outbox.last_outcome, 'credential_recovery_required')
      )
    );
  const committedRecoveryIntent = db
    .select({ one: sql`1` })
    .from(uts_web_authority_intents)
    .where(
      and(
        eq(uts_web_authority_intents.subject, userId),
        eq(uts_web_authority_intents.phase, 'committed'),
        eq(uts_web_authority_intents.recovery_required, true)
      )
    );
  const { rows } = await db.execute<{
    dead_event: boolean;
    hold_committed: boolean;
    import_refused: boolean;
  }>(
    sql`SELECT EXISTS (${deadAuthorityEvent}) AS dead_event,
      EXISTS (${committedRecoveryIntent}) AS hold_committed,
      EXISTS (${refusedImport}) AS import_refused`
  );
  const [row] = rows;
  if (row?.dead_event || row?.hold_committed) return 'quarantined';
  if (row?.import_refused) return 'import_refused';
  return 'none';
}
