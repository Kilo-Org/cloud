import { OrganizationDomainState } from '@workos-inc/node';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getWorkOsClient } from '@/lib/workos';

export type WorkosAuthority = { id: string; connectionIds: string[]; verifiedDomains: string[] };

/** The SDK's 404: the provider holds no such object, which is an answer, not a failure. */
export function isWorkosNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 404;
}

export async function lookupSso(appOrganizationId: string): Promise<WorkosAuthority | null> {
  const workos = await getWorkOsClient();
  const organization = await workos.organizations
    .getOrganizationByExternalId(appOrganizationId)
    .catch((error: unknown) => {
      if (isWorkosNotFound(error)) return null;
      throw error;
    });
  if (!organization) return null;
  if (organization.externalId !== appOrganizationId)
    throw new Error('WorkOS organization mapping changed');
  const connections = await workos.sso.listConnections({
    organizationId: organization.id,
    limit: 100,
  });
  if (connections.listMetadata.after) throw new Error('Too many WorkOS connections to synchronize');
  return {
    id: organization.id,
    connectionIds: connections.data
      .filter(item => item.state === 'active' && item.organizationId === organization.id)
      .map(item => item.id)
      .sort(),
    verifiedDomains: (organization.domains ?? [])
      .filter(item => item.state === OrganizationDomainState.Verified)
      .map(item => item.domain.toLowerCase()),
  };
}

/**
 * The SSO authority this organization's members are actually held to: only an organization whose
 * domain the effective policy marks `required`. A WorkOS organization that merely exists (or holds
 * its own optional connection) is not an enforcement source.
 */
export async function lookupRequiredSso(
  appOrganizationId: string
): Promise<WorkosAuthority | null> {
  // The canonical policy walks the parent chain, so a child organization that inherits a
  // mandatory parent policy is held to it. An unresolvable required policy refuses rather than
  // silently skipping SSO.
  const policy = await resolveEffectiveOrganizationSsoPolicy(appOrganizationId);
  if (policy.status === 'not_required') return null;
  if (policy.status === 'misconfigured') throw new Error('SSO policy is unavailable');
  const authority = await lookupSso(policy.sourceOrganizationId);
  // A required policy whose WorkOS organization cannot be resolved refuses instead of silently
  // skipping the SSO check.
  if (authority === null) throw new Error('SSO authority is unavailable');
  return authority;
}
