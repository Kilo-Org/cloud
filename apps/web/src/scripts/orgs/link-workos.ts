import { LinkWorkosRefused, linkWorkos } from '@/lib/organizations/link-workos';
import {
  WorkOsOrganizationLinkError,
  linkWorkOsOrganization,
} from '@/lib/organizations/workos-organization-link';
import type { ScriptOutcome } from '@/scripts/lib/script-outcome';

export async function run(
  organizationId: string,
  workosOrgId: string
): Promise<ScriptOutcome | void> {
  if (!organizationId || !workosOrgId) {
    console.error(
      'Usage: pnpm script src/scripts/orgs/link-workos.ts <organization_id> <workos_org_id>'
    );
    return { exitCode: 1 };
  }
  console.log(
    'Linking WorkOS organization:',
    workosOrgId,
    'to local organization:',
    organizationId
  );
  try {
    const linked = await linkWorkos(organizationId, workosOrgId);
    if (!linked) {
      console.error('Organization not found:', organizationId);
      return { exitCode: 1 };
    }
    await linkWorkOsOrganization(organizationId, workosOrgId);
  } catch (error) {
    if (!(error instanceof LinkWorkosRefused) && !(error instanceof WorkOsOrganizationLinkError)) {
      throw error;
    }
    console.error(error.message);
    return { exitCode: 1 };
  }
  console.log('Successfully linked WorkOS organization to local organization');
}
