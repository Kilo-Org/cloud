import { sql, type SQL } from 'drizzle-orm';

import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { normalizeSsoDomain } from '@kilocode/web-shared/lib/organizations/company-domain';

/**
 * The mailbox (SSO) domain authority writer contract.
 *
 * `resolveSsoAuthorityForDomain` and the effective-policy resolver read the live
 * organizations that claim a domain in `organization_sso_domains`: an
 * organization that claims a domain while it has a parent is a child claim, and
 * a domain claimed by no live root is unclaimed. Three kinds of write can change
 * that answer:
 *
 * - claiming, or releasing a domain (`addSsoDomain`, `removeSsoDomain`, SCIM
 *   capture, `deleteConfig`);
 * - making a domain owner a child or a root (`setParent`, directory group
 *   binding);
 * - making a claim live or not (`markOrganizationAsDeleted`).
 *
 * Every one of them takes the same advisory lock for every normalized domain
 * whose authority or effective policy the write can change, in this order:
 *
 * 1. the candidate organization rows, locked in ascending id order;
 * 2. the normalized domain keys below, in ascending order, including domains no
 *    organization claims yet.
 *
 * A reader that must observe one exact authority state (the Web bootstrap
 * evidence transaction) takes the same two steps in the same order, so its
 * evidence cannot change between the row lock and the domain read. A domain key
 * must never be taken before an organization row lock.
 *
 * `pg_advisory_xact_lock` releases with the transaction, so no lock is held
 * across an HTTP call.
 */
export function ssoDomainAuthorityLockKey(domain: string): string | null {
  const normalized = normalizeSsoDomain(domain);
  return normalized === null ? null : `sso-domain:${normalized}`;
}

/**
 * The normalized, duplicate-free, ascending domain set a lock acquisition takes.
 * Domains that are absent or not valid SSO domains are skipped: the authority
 * resolver never matches them, so they have no authority to fence.
 */
export function ssoDomainAuthorityDomains(
  domains: readonly (string | null | undefined)[]
): string[] {
  const normalized = new Set<string>();
  for (const domain of domains) {
    if (!domain) continue;
    const key = ssoDomainAuthorityLockKey(domain);
    if (key) normalized.add(key.slice('sso-domain:'.length));
  }
  return [...normalized].sort();
}

const SSO_DOMAIN_LOCK_PREFIX = sql`'sso-domain:'`;
const ORGANIZATION_HIERARCHY_LOCK_PREFIX = sql`'org-hierarchy:'`;

async function lockOrderedKeys(
  tx: DrizzleTransaction,
  prefix: SQL,
  keys: readonly string[]
): Promise<void> {
  if (keys.length === 0) return;
  await tx.execute(sql`
    WITH ordered_keys AS MATERIALIZED (
      SELECT lock_key, ordinal
      FROM unnest(${sql.param(keys)}::text[]) WITH ORDINALITY AS t(lock_key, ordinal)
      ORDER BY ordinal
    )
    SELECT pg_advisory_xact_lock(hashtextextended(${prefix} || lock_key, 0))
    FROM ordered_keys
  `);
}

export async function lockSsoDomainAuthorities(
  tx: DrizzleTransaction,
  domains: readonly (string | null | undefined)[]
): Promise<void> {
  await lockOrderedKeys(tx, SSO_DOMAIN_LOCK_PREFIX, ssoDomainAuthorityDomains(domains));
}

// Hierarchy writers take these keys before billing agreements, organization rows or domain keys.
export async function lockOrganizationHierarchyMutations(
  tx: DrizzleTransaction,
  organizationIds: readonly (string | null | undefined)[]
): Promise<void> {
  const ordered = [
    ...new Set(organizationIds.filter(id => id != null).map(id => id.toLowerCase())),
  ].sort();
  await lockOrderedKeys(tx, ORGANIZATION_HIERARCHY_LOCK_PREFIX, ordered);
}
