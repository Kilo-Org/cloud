import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { advisoryLockSql, advisoryTryLockSharedSql } from '../db/advisory-locks';
import type { UtsDb } from '../db/client';
import { accounts, sessionIngestRuntimeParents } from '../db/schema';

export function lockSubject(tx: UtsDb, subject: string) {
  return tx.execute(sql`SELECT ${advisoryLockSql('subject', sql`${subject}::text`, 'exclusive')}`);
}

/** Serialize credential issuance against subject-wide revocation without blocking other readers. */
export function lockSubjectShared(tx: UtsDb, subject: string) {
  return tx.execute(sql`select ${advisoryLockSql('subject', sql`${subject}::text`, 'shared')}`);
}

export async function tryLockSubjectShared(tx: UtsDb, subject: string): Promise<boolean> {
  const { rows } = await tx.execute<{ locked: boolean }>(sql`
    SELECT ${advisoryTryLockSharedSql('subject', sql`${subject}::text`)} AS locked
  `);
  return rows[0]?.locked === true;
}

/** Acquire shared subject advisory locks for every distinct subject in one statement. */
export async function tryLockSubjectsShared(
  tx: UtsDb,
  subjects: readonly string[]
): Promise<boolean> {
  const distinct = [...new Set(subjects)].sort();
  if (distinct.length === 0) return true;
  const values = sql.join(
    distinct.map(subject => sql`${subject}`),
    sql`, `
  );
  const { rows } = await tx.execute<{ locked: boolean }>(sql`
    SELECT coalesce(bool_and(locked), true) AS locked
    FROM (
      SELECT ${advisoryTryLockSharedSql('subject', sql`subject::text`)} AS locked
      FROM unnest(array[${values}]::text[]) AS subject
    ) AS locks
  `);
  return rows[0]?.locked === true;
}

/**
 * The shared organization lock a membership read or a session bind takes, so no organization
 * authority write commits between its reads and its own write.
 */
export function lockOrganizationAuthorityShared(tx: UtsDb, orgId: string) {
  return tx.execute(
    sql`select ${advisoryLockSql('organization', sql`${orgId}::uuid::text`, 'shared')}`
  );
}

export function lockSsoDomain(tx: UtsDb, domain: string, mode: 'shared' | 'exclusive') {
  return tx.execute(sql`select ${advisoryLockSql('ssoDomain', sql`${domain}::text`, mode)}`);
}

type RowLockMode = 'key share' | 'share' | 'no key update' | 'update';

export function lockAccount(tx: UtsDb, id: string, mode: RowLockMode) {
  return tx
    .select({ id: accounts.id, status: accounts.status })
    .from(accounts)
    .where(eq(accounts.id, id))
    .for(mode);
}

/** Lock several account rows in primary-key order so concurrent callers cannot deadlock. */
export function lockAccounts(tx: UtsDb, ids: readonly string[], mode: RowLockMode) {
  const distinct = [...new Set(ids)].sort();
  if (distinct.length === 0) return Promise.resolve([]);
  return tx
    .select({ id: accounts.id, status: accounts.status })
    .from(accounts)
    .where(inArray(accounts.id, distinct))
    .orderBy(asc(accounts.id))
    .for(mode);
}

export function lockSessionIngestParent(tx: UtsDb, id: string, accountId: string) {
  const parent = sessionIngestRuntimeParents;
  return tx
    .select({ id: parent.id })
    .from(parent)
    .where(and(eq(parent.id, id), eq(parent.accountId, accountId)))
    .for('share');
}
