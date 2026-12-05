import { LinkWorkosRefused, linkWorkos } from '@/lib/organizations/link-workos';

export async function run(
  organizationId: string,
  workosOrgId: string,
  previousOrganizationId?: string
) {
  if (!organizationId || !workosOrgId) {
    console.error(
      'Usage: pnpm script src/scripts/orgs/link-workos.ts <organization_id> <workos_org_id> [previous_organization_id]'
    );
    process.exit(1);
  }
  console.log(
    'Linking WorkOS organization:',
    workosOrgId,
    'to local organization:',
    organizationId
  );
  try {
    const linked = await linkWorkos(organizationId, workosOrgId, previousOrganizationId);
    if (!linked) {
      console.error('Organization not found:', organizationId);
      process.exit(1);
    }
  } catch (error) {
    if (!(error instanceof LinkWorkosRefused)) throw error;
    console.error(error.message);
    process.exit(1);
  }
  console.log('Successfully linked WorkOS organization to local organization');
  process.exit(0);
}
