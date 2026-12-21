import { z } from 'zod';
import type { Owner } from './core/types';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';

/** Shared zod schema for endpoints that optionally accept an organizationId. */
export const optionalOrgInput = z
  .object({ organizationId: z.string().uuid().optional() })
  .optional();

/**
 * Build an Owner value from the request context.
 *
 * The only check here is the credential's tenant binding: an organization-bound
 * credential cannot fall through to the personal namespace. Org membership is NOT
 * checked, so callers should use {@link resolveAuthorizedOwner}, or call
 * {@link ensureIntegrationAccess} explicitly before this function.
 */
export function resolveOwner(ctx: TRPCContext, organizationId?: string): Owner {
  // A credential bound to an organization acts only in it; an omitted target would
  // otherwise reach the caller's personal namespace, which the credential never covers.
  assertSignedOrganizationScope(ctx, organizationId);
  return organizationId ? { type: 'org', id: organizationId } : { type: 'user', id: ctx.user.id };
}

export async function ensureIntegrationAccess(
  ctx: TRPCContext,
  organizationId?: string,
  roles?: readonly OrganizationRole[]
) {
  if (organizationId) {
    await ensureOrganizationAccess(ctx, organizationId, roles ?? ORGANIZATION_BILLING_ROLES);
  }
}

/**
 * Validates org membership (when applicable) and returns the resolved Owner.
 * Combines {@link ensureIntegrationAccess} + {@link resolveOwner} in a single call
 * so callers cannot forget the access check.
 */
export async function resolveAuthorizedOwner(
  ctx: TRPCContext,
  organizationId?: string,
  roles?: readonly OrganizationRole[]
): Promise<Owner> {
  // The credential's tenant decides before the membership read, so no reader of this
  // resolver depends on resolveOwner alone to refuse the personal namespace.
  assertSignedOrganizationScope(ctx, organizationId);
  await ensureIntegrationAccess(ctx, organizationId, roles);
  return resolveOwner(ctx, organizationId);
}
