import { and, eq, sql } from 'drizzle-orm';
import { uts_account_import_outbox, uts_web_authority_outbox } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';

/**
 * Whether UTS holds this account in its credential-recovery quarantine, as the Web last saw it:
 * an authority event dead-lettered on `credential_recovery_required`, or an account import that
 * settled as a conflict for the same reason. Either way the user cannot sign in until a
 * superadmin clears the quarantine.
 */
export async function isUtsRecoveryRequired(userId: string): Promise<boolean> {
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
  const conflictedImport = db
    .select({ one: sql`1` })
    .from(uts_account_import_outbox)
    .where(
      and(
        eq(uts_account_import_outbox.user_id, userId),
        eq(uts_account_import_outbox.status, 'conflict'),
        eq(uts_account_import_outbox.last_outcome, 'credential_recovery_required')
      )
    );
  const { rows } = await db.execute<{ required: boolean }>(
    sql`SELECT EXISTS (${deadAuthorityEvent}) OR EXISTS (${conflictedImport}) AS required`
  );
  return rows[0]?.required === true;
}
