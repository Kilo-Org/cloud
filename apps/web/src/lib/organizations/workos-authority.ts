import { OrganizationDomainState } from '@workos-inc/node';
import { eq } from 'drizzle-orm';
import { organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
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

/**
 * The SSO authority this organization's members are actually held to: only an organization whose
 * domain the effective policy marks `required`. A WorkOS organization that merely exists (or holds
 * its own optional connection) is not an enforcement source.
 */
export async function lookupRequiredSso(
  appOrganizationId: string
): Promise<WorkosAuthority | null> {
  const [organization] = await db
    .select({ ssoDomain: organizations.sso_domain })
    .from(organizations)
    .where(eq(organizations.id, appOrganizationId))
    .limit(1);
  const domain = organization?.ssoDomain;
  if (!domain) return null;
  const authority = await resolveSsoAuthorityForDomain(domain);
  if (authority.status !== 'required') return null;
  return lookupSso(authority.sourceOrganizationId);
}
