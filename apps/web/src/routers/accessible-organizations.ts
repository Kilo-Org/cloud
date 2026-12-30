import 'server-only';
import { inArray, isNull, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import {
  admitsSsoPolicy,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/app-shared/organizations/sso-policy';
import {
  loadEffectiveMembershipSsoRows,
  projectMembershipSsoPolicyRows,
} from '@kilocode/web-shared/lib/organizations/effective-membership';
import { resolveEffectiveOrganizationSsoPoliciesFromRows } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import {
  ORGANIZATION_SSO_UNAVAILABLE_MESSAGE,
  ssoProofFromContext,
  type OrganizationSsoProofContext,
} from '@/lib/organizations/organization-sso-admission';

export type AccessibleOrganizationsContext = Parameters<typeof ensureOrganizationAccess>[0] &
  OrganizationSsoProofContext & {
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
  // One UNION ALL read returns both the effective memberships and the inline
  // organization/parent SSO policy inputs, so policy admission needs no second
  // database round trip.
  const rows = await loadEffectiveMembershipSsoRows(ctx.user.id);
  const { organizationIds: candidateIds, policyRows } = projectMembershipSsoPolicyRows(rows);
  if (candidateIds.length === 0) {
    return [];
  }

  let policies: Map<string, EffectiveOrganizationSsoPolicy>;
  try {
    policies = await resolveEffectiveOrganizationSsoPoliciesFromRows(policyRows, candidateIds);
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: ORGANIZATION_SSO_UNAVAILABLE_MESSAGE,
    });
  }

  const proof = ssoProofFromContext(ctx);
  return candidateIds.filter(organizationId => {
    const policy = policies.get(organizationId);
    return policy !== undefined && admitsSsoPolicy(policy, proof);
  });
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
