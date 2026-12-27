import { platform_integrations, type PlatformIntegration } from '@kilocode/db/schema';
import { eq, isNull, sql } from 'drizzle-orm';
import type { Owner } from './types';

type OwnerColumns = {
  owned_by_organization_id: string | null;
  owned_by_user_id: string | null;
};

/**
 * Narrow a row's XOR `owned_by_organization_id` / `owned_by_user_id` columns
 * into a discriminated `Owner`. The DB schema enforces that exactly one of
 * the two columns is non-null (see the `*_owner_check` CHECK constraints).
 */
export function ownerFromIntegration(row: OwnerColumns): Owner {
  if (row.owned_by_organization_id) return { type: 'org', id: row.owned_by_organization_id };
  return { type: 'user', id: row.owned_by_user_id as string };
}

/**
 * Query predicate matching rows owned by exactly `owner`: the owner column
 * matches and the opposite owner column is null.
 */
export function getOwnershipConditions(owner: Owner) {
  return owner.type === 'user'
    ? [
        eq(platform_integrations.owned_by_user_id, owner.id),
        isNull(platform_integrations.owned_by_organization_id),
      ]
    : [
        eq(platform_integrations.owned_by_organization_id, owner.id),
        isNull(platform_integrations.owned_by_user_id),
      ];
}

/** Whether the row belongs to exactly the given owner. */
export function isOwnedBy(integration: PlatformIntegration, owner: Owner): boolean {
  return owner.type === 'user'
    ? integration.owned_by_user_id === owner.id && integration.owned_by_organization_id === null
    : integration.owned_by_organization_id === owner.id && integration.owned_by_user_id === null;
}

/**
 * The complement of `isOwnedBy` as a filter. `NOT` over the nullable owner columns
 * would drop rows, so each owner is compared with `IS NOT DISTINCT FROM` and the
 * other owner column with `IS NULL`.
 */
export function isOwnedByAnotherOwner(owner: Owner) {
  return owner.type === 'user'
    ? sql`NOT (${platform_integrations.owned_by_user_id} IS NOT DISTINCT FROM ${owner.id} AND ${platform_integrations.owned_by_organization_id} IS NULL)`
    : sql`NOT (${platform_integrations.owned_by_organization_id} IS NOT DISTINCT FROM ${owner.id} AND ${platform_integrations.owned_by_user_id} IS NULL)`;
}
