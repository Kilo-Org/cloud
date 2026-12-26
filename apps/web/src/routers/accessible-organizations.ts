import 'server-only';
import { inArray, isNull, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { filterOrganizationIdsBySsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-context';
import {
  callerRoleFields,
  selectCallerRoleRows,
} from '@kilocode/web-shared/lib/organizations/effective-membership';
import type { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';

export type AccessibleOrganizationsContext = Parameters<typeof ensureOrganizationAccess>[0] & {
  signedOrganizationId?: string;
  utsPersonalScopeOnly?: true;
};

/**
 * Live organizations an unfiltered query may read beyond personal rows: the
 * caller's direct and inherited memberships whose effective SSO policy admits
 * the credential's verified provenance. Fails closed when policy lookup fails.
 */
export async function resolveAccessibleOrganizationIds(
  ctx: AccessibleOrganizationsContext
): Promise<string[]> {
  const rows = await selectCallerRoleRows(ctx.user.id, () => sql`true`, callerRoleFields);
  const candidateIds = [...new Set(rows.map(row => row.organizationId.toLowerCase()))];
  return filterOrganizationIdsBySsoPolicy(ctx, candidateIds);
}

/** Matches rows of the named tenants, where `null` is the personal tenant. */
export function tenantCondition(column: AnyColumn, tenants: readonly (string | null)[]): SQL {
  const organizationIds = tenants.filter(tenant => tenant !== null);
  const conditions = [
    ...(tenants.includes(null) ? [isNull(column)] : []),
    ...(organizationIds.length > 0 ? [inArray(column, organizationIds)] : []),
  ];
  return or(...conditions) ?? sql`false`;
}
