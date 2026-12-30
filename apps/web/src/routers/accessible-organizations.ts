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
import {
  personalUtsBearerSsoContext,
  resolveEffectiveOrganizationSsoPoliciesFromRows,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { KILO_MOBILE_CLIENT_ID } from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';
import { resolveSidebarPrefetchOrganizationAccess } from './sidebar-prefetch-access';
import {
  ORGANIZATION_SSO_UNAVAILABLE_MESSAGE,
  ssoProofFromContext,
  type OrganizationSsoProofContext,
} from '@/lib/organizations/organization-sso-admission';

export type AccessibleOrganizationsContext = Parameters<typeof ensureOrganizationAccess>[0] &
  OrganizationSsoProofContext & {
    utsPersonalScopeOnly?: true;
  };

export type SessionTenantContext = AccessibleOrganizationsContext &
  Pick<TRPCContext, 'userBearerClientId'>;

/**
 * A personal UTS history grant without a signed organization. A client-scoped grant (mobile,
 * extension, ...) or a non-interactive grant is personal; an interactive UTS user bearer without
 * a client id carries `utsInteractiveSso` and keeps ordinary SSO-filtered access instead of
 * grant-only bounds.
 */
export function isPersonalUtsBearer(ctx: SessionTenantContext): boolean {
  return (
    ctx.userBearerFamily === 'uts' &&
    ctx.signedOrganizationId === undefined &&
    (ctx.userBearerClientId !== undefined || ctx.utsInteractiveSso === undefined)
  );
}

/**
 * A personal UTS grant that never reads a session in any organization: a personal-only MCP grant,
 * or a personal grant of any client but the mobile app. The mobile app's personal grant names the
 * organization it reads, which then answers to membership and the organization's live SSO policy.
 */
export function isPersonalOnlyUtsBearer(ctx: SessionTenantContext): boolean {
  return (
    ctx.utsPersonalScopeOnly === true ||
    (isPersonalUtsBearer(ctx) && ctx.userBearerClientId !== KILO_MOBILE_CLIENT_ID)
  );
}

/**
 * The stored row's tenant decides: a signed or personal-only delegated credential acts only in its
 * own tenant, and an organization row also needs live membership. Ownership (`kilo_user_id`) alone
 * never admits.
 */
export async function assertSessionTenantAccess(
  ctx: SessionTenantContext,
  organizationId: string | null
): Promise<void> {
  assertSignedOrganizationScope(ctx, organizationId ?? undefined);
  if (organizationId === null) return;
  // A personal UTS grant reaches an organization's session only from the mobile app.
  if (isPersonalOnlyUtsBearer(ctx)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  }
  await ensureOrganizationAccess(personalUtsBearerSsoContext(ctx), organizationId);
}

/**
 * The tenants a list or search reads, where `null` is the personal tenant: a personal-only
 * delegated grant reads personal rows only, a signed organization credential reads its own
 * organization, and any named organization needs live access. An unfiltered list reads personal
 * rows and the live organizations whose SSO policy admits the credential.
 */
export async function resolveSessionListTenants(
  ctx: SessionTenantContext,
  organizationId: string | null | undefined
): Promise<(string | null)[]> {
  const scopedOrganizationId =
    organizationId === undefined ? ctx.signedOrganizationId : organizationId;
  assertSignedOrganizationScope(ctx, scopedOrganizationId ?? undefined);
  if (isPersonalOnlyUtsBearer(ctx)) {
    if (organizationId !== undefined && organizationId !== null) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
    }
    return [null];
  }
  // The mobile app's personal grant lists an organization only when the input names it; an
  // omitted organization stays personal.
  if (isPersonalUtsBearer(ctx) && (organizationId === undefined || organizationId === null)) {
    return [null];
  }
  if (scopedOrganizationId === undefined) {
    return [null, ...(await resolveAccessibleOrganizationIds(ctx))];
  }
  if (scopedOrganizationId === null) {
    return [null];
  }
  await resolveSidebarPrefetchOrganizationAccess(ctx, scopedOrganizationId, () =>
    ensureOrganizationAccess(personalUtsBearerSsoContext(ctx), scopedOrganizationId)
  );
  return [scopedOrganizationId];
}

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
