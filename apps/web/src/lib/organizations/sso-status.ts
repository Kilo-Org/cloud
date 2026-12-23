import { getWorkOsClient } from '@/lib/workos';
import { OrganizationDomainState } from '@workos-inc/node';
import type { OrganizationSsoStatusView } from '@kilocode/web-shared/lib/organizations/organization-types';

export async function getWorkOsOrganizationByExternalId(externalId: string) {
  const workos = await getWorkOsClient();
  try {
    return await workos.organizations.getOrganizationByExternalId(externalId);
  } catch (e: unknown) {
    if (e && typeof e === 'object' && 'status' in e && e.status === 404) {
      return null;
    }
    throw e;
  }
}

async function hasWorkOsConnections(organizationId: string) {
  const workos = await getWorkOsClient();
  const connections = await workos.sso.listConnections({
    organizationId,
  });
  return connections.data.length > 0;
}

export type OrganizationSsoStatusRead = {
  workosOrganization: NonNullable<Awaited<ReturnType<typeof getWorkOsOrganizationByExternalId>>>;
  status: OrganizationSsoStatusView;
};

/**
 * Reads the member-visible SSO status for an organization from WorkOS. Returns
 * `false` when the organization has no WorkOS organization bound to it. Throws
 * when WorkOS cannot answer, so callers decide whether that is a page failure
 * or falls back to a client read.
 */
export async function readOrganizationSsoStatus(
  organizationId: string
): Promise<OrganizationSsoStatusRead | false> {
  const workosOrganization = await getWorkOsOrganizationByExternalId(organizationId);
  if (!workosOrganization) {
    return false;
  }

  // Check domain verification status
  const isDomainVerified =
    workosOrganization.domains?.some(domain => domain.state === OrganizationDomainState.Verified) ||
    false;

  // Check if organization has SSO connections
  const hasConnection = await hasWorkOsConnections(workosOrganization.id);

  // The summary names the domain its verification state describes: the verified
  // one when the organization holds one, otherwise the first configured domain.
  const primaryDomain =
    workosOrganization.domains?.find(domain => domain.state === OrganizationDomainState.Verified) ??
    workosOrganization.domains?.[0];

  const status: OrganizationSsoStatusView = {
    isDomainVerified,
    hasConnection,
    domain: primaryDomain?.domain ?? null,
  };

  return { workosOrganization, status };
}
