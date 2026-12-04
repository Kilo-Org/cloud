import { type SQL, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';

export function lockOrganizationAuthority(tx: UtsDb, orgId: string) {
  return tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('uts.organization:' || ${orgId}::uuid::text, 0))`);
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
