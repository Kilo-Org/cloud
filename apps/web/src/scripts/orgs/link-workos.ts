import { getWorkOsClient } from '@/lib/workos';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { linkWorkOsOrganization } from '@/lib/organizations/workos-organization-link';

export async function run(organizationId: string, workosOrgId: string) {
  if (!organizationId || !workosOrgId) {
    console.error(
      'Usage: pnpm script src/scripts/orgs/link-workos.ts <organization_id> <workos_org_id>'
    );
    process.exit(1);
  }
  console.log(
    'Linking WorkOS organization:',
    workosOrgId,
    'to local organization:',
    organizationId
  );
  const org = await getOrganizationById(organizationId);
  if (!org) {
    console.error('Organization not found:', organizationId);
    process.exit(1);
  }
  const workos = await getWorkOsClient();
  await workos.organizations.updateOrganization({
    organization: workosOrgId,
    externalId: organizationId,
  });
  await linkWorkOsOrganization(organizationId, workosOrgId);
  console.log('Successfully linked WorkOS organization to local organization');
  process.exit(0);
}
