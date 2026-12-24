import 'server-only';
import { inArray, isNull, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import {
  admitsSsoPolicy,
  browserSsoProof,
  interactiveSsoProof,
  NO_SSO_PROOF,
  type EffectiveOrganizationSsoPolicy,
  type SsoProof,
} from '@kilocode/app-shared/organizations/sso-policy';
import { resolveEffectiveOrganizationSsoPolicies } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  callerRoleFields,
  selectCallerRoleRows,
} from '@kilocode/web-shared/lib/organizations/effective-membership';
import type { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';

export type AccessibleOrganizationsContext = Parameters<typeof ensureOrganizationAccess>[0] & {
  signedOrganizationId?: string;
  utsPersonalScopeOnly?: true;
};

function ssoProofFromContext(ctx: AccessibleOrganizationsContext): SsoProof {
  if (ctx.userBearerFamily === 'uts' && ctx.utsInteractiveSso !== undefined) {
    return interactiveSsoProof({
      amr: ctx.utsInteractiveSso.amr,
      tokenOrganizationId: ctx.signedOrganizationId,
      workosOrganizationId: ctx.utsInteractiveSso.ssoOrganizationId,
    });
  }
  if (ctx.browserSso !== undefined) {
    return browserSsoProof({
      kiloSourceOrganizationId: ctx.browserSso.ssoOrganizationId,
      workosOrganizationId: ctx.browserSso.workosOrganizationId,
    });
  }
  return NO_SSO_PROOF;
}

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
  if (candidateIds.length === 0) {
    return [];
  }

  let policies: Map<string, EffectiveOrganizationSsoPolicy>;
  try {
    policies = await resolveEffectiveOrganizationSsoPolicies(candidateIds);
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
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
