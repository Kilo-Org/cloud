import { kilocode_users, normalizedEmailSql } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { normalizeEmail, normalizeEmailVariants } from '@kilocode/web-shared/lib/email-address';
import { and, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

type PrimaryMailboxColumns = {
  normalized_email: AnyPgColumn;
  google_user_email: AnyPgColumn;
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
function normalizedEmailTargets(emails: readonly string[]): string[] {
  return [...new Set(emails.flatMap(email => normalizeEmailVariants(email)))];
}

export function primaryMailboxMatch(
  email: string,
  table: PrimaryMailboxColumns = kilocode_users,
  normalizedEmail: string = normalizeEmail(email)
): SQL {
  const targets = [
    ...new Set([
      normalizedEmail,
      ...normalizeEmailVariants(email),
      ...normalizeEmailVariants(normalizedEmail),
    ]),
  ];
  return sql`(${inArray(table.normalized_email, targets)} OR (${isNull(
    table.normalized_email
  )} AND ${inArray(normalizedEmailSql(table.google_user_email), targets)}))`;
}

/** Set-based form of {@link primaryMailboxMatch} for conflict lookups across many emails. */
export function primaryMailboxesMatch(
  emails: readonly string[],
  table: PrimaryMailboxColumns = kilocode_users
): SQL {
  const normalizedEmails = normalizedEmailTargets(emails);
  return sql`(${inArray(table.normalized_email, normalizedEmails)} OR (${isNull(
    table.normalized_email
  )} AND ${inArray(normalizedEmailSql(table.google_user_email), normalizedEmails)}))`;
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
