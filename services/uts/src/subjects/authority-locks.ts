import { and, eq, sql, type SQLWrapper } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { accounts, sessionIngestRuntimeParents } from '../db/schema';

/** The single-source advisory-lock key for a subject (`uts.subject:<subject>`). */
export function subjectLockKey(subject: string | SQLWrapper) {
  return sql`hashtextextended('uts.subject:' || ${subject}::text, 0)`;
}

export function lockSubject(tx: UtsDb, subject: string) {
  return tx.execute(sql`SELECT pg_advisory_xact_lock(${subjectLockKey(subject)})`);
}

/** Serialize credential issuance against subject-wide revocation without blocking other readers. */
export function lockSubjectShared(tx: UtsDb, subject: string) {
  return tx.execute(sql`select pg_advisory_xact_lock_shared(${subjectLockKey(subject)})`);
}

export async function tryLockSubjectShared(tx: UtsDb, subject: string): Promise<boolean> {
  const { rows } = await tx.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock_shared(${subjectLockKey(subject)}) AS locked`
  );
  return rows[0]?.locked === true;
}

/**
 * The shared organization lock a membership read or a session bind takes, so no organization
 * authority write commits between its reads and its own write.
 */
export function lockOrganizationAuthorityShared(tx: UtsDb, orgId: string) {
  return tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended('uts.organization:' || ${orgId}::uuid::text, 0))`
  );
}

export function lockSsoDomain(tx: UtsDb, domain: string, mode: 'shared' | 'exclusive') {
  const lock = mode === 'shared' ? sql`pg_advisory_xact_lock_shared` : sql`pg_advisory_xact_lock`;
  return tx.execute(sql`select ${lock}(hashtextextended('uts.sso_domain:' || ${domain}::text, 0))`);
}

type RowLockMode = 'key share' | 'share' | 'no key update' | 'update';

export function lockAccount(tx: UtsDb, id: string, mode: RowLockMode) {
  return tx
    .select({ id: accounts.id, status: accounts.status })
    .from(accounts)
    .where(eq(accounts.id, id))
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
