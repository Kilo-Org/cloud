import { OrganizationDomainState } from '@workos-inc/node';
import { getWorkOsClient } from '@/lib/workos';

export type WorkosAuthority = { id: string; connectionIds: string[]; verifiedDomains: string[] };

export async function lookupSso(appOrganizationId: string): Promise<WorkosAuthority | null> {
  const workos = await getWorkOsClient();
  const organization = await workos.organizations
    .getOrganizationByExternalId(appOrganizationId)
    .catch((error: unknown) => {
      if (typeof error === 'object' && error !== null && 'status' in error && error.status === 404)
        return null;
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
