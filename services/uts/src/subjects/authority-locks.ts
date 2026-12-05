import { and, eq, type SQL, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { accounts, orgMemberships, sessionIngestRuntimeParents } from '../db/schema';

export function lockSubject(tx: UtsDb, subject: string) {
  return tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || ${subject}::text, 0))`
  );
}

export function lockOrganizationAuthority(tx: UtsDb, orgId: string) {
  return tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('uts.organization:' || ${orgId}::uuid::text, 0))`
  );
}

/**
 * The shared half of `lockOrganizationAuthority`: authority sync holds the exclusive lock before
 * it writes connections, domains or the policy, so a reader that takes this one sees one complete
 * authority and no sync can commit between its reads and its own write.
 */
export function lockOrganizationAuthorityShared(tx: UtsDb, orgId: string) {
  return tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended('uts.organization:' || ${orgId}::uuid::text, 0))`
  );
}

export async function tryLockOrganizationAuthorityShared(tx: UtsDb, orgId: string) {
  const { rows } = await tx.execute<{ locked: boolean }>(sql`
    select pg_try_advisory_xact_lock_shared(hashtextextended('uts.organization:' || ${orgId}::uuid::text, 0)) as locked
  `);
  return rows[0]?.locked === true;
}

export function ssoDomainLockKey(domain: string | SQL) {
  return sql`hashtextextended('uts.sso_domain:' || ${domain}::text, 0)`;
}

export function lockSsoDomain(tx: UtsDb, domain: string, mode: 'shared' | 'exclusive') {
  const lock = mode === 'shared' ? sql`pg_advisory_xact_lock_shared` : sql`pg_advisory_xact_lock`;
  return tx.execute(sql`select ${lock}(${ssoDomainLockKey(domain)})`);
}

type RowLockMode = 'key share' | 'share' | 'no key update' | 'update';

export function lockAccount(tx: UtsDb, id: string, mode: RowLockMode) {
  return tx
    .select({ id: accounts.id, status: accounts.status })
    .from(accounts)
    .where(eq(accounts.id, id))
    .for(mode);
}

export function lockMembership(
  tx: UtsDb,
  orgId: string,
  accountId: string,
  mode: RowLockMode,
  filter?: SQL
) {
  return tx
    .select({ status: orgMemberships.status, role: orgMemberships.role })
    .from(orgMemberships)
    .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.accountId, accountId), filter))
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
