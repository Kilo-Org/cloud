import { kilocode_users } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { AnyColumn, SQL } from 'drizzle-orm';

type PrimaryMailboxColumns = {
  normalized_email: AnyColumn;
  google_user_email: AnyColumn;
};

export async function lockPrimaryMailbox(
  tx: DrizzleTransaction,
  normalizedEmail: string
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`primary-mailbox:${normalizedEmail}`}, 0))`
  );
}

/**
 * Canonical primary-mailbox match: the stored normalized address, plus the
 * legacy fallback for rows written before `normalized_email` existed.
 */
export function primaryMailboxMatch(
  email: string,
  table: PrimaryMailboxColumns = kilocode_users,
  normalizedEmail: string = normalizeEmail(email)
): SQL {
  return sql`(${eq(table.normalized_email, normalizedEmail)} OR (${isNull(
    table.normalized_email
  )} AND lower(${table.google_user_email}) = lower(${email.trim()})))`;
}

/** Set-based form of {@link primaryMailboxMatch} for conflict lookups across many emails. */
export function primaryMailboxesMatch(
  emails: readonly string[],
  table: PrimaryMailboxColumns = kilocode_users
): SQL {
  const normalizedEmails = [...new Set(emails.map(normalizeEmail))];
  const lowerEmails = [...new Set(emails.map(email => email.toLowerCase().trim()))];
  return sql`(${inArray(table.normalized_email, normalizedEmails)} OR (${isNull(
    table.normalized_email
  )} AND ${inArray(sql`lower(${table.google_user_email})`, lowerEmails)}))`;
}

export async function lockAndFindConflictingPrimaryMailbox(
  tx: DrizzleTransaction,
  email: string,
  normalizedEmail: string,
  exceptUserId?: string
): Promise<string | undefined> {
  await lockPrimaryMailbox(tx, normalizedEmail);
  const [conflict] = await tx
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(
      and(
        exceptUserId === undefined ? undefined : ne(kilocode_users.id, exceptUserId),
        primaryMailboxMatch(email, kilocode_users, normalizedEmail)
      )
    )
    .limit(1);
  return conflict?.id;
}
