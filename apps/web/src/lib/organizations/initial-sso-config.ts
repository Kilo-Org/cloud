import type { OrganizationSsoConfigView } from '@kilocode/web-shared/lib/organizations/organization-types';
import { readOrganizationSsoStatus } from '@/lib/organizations/sso-status';

export async function loadInitialSsoConfig(
  organizationId: string
): Promise<Extract<OrganizationSsoConfigView, { kind: 'status' }> | false | undefined> {
  try {
    const read = await readOrganizationSsoStatus(organizationId);
    return read === false ? false : { kind: 'status' as const, ...read.status };
  } catch {
    // Fall back to the client read. On a dashboard a failed status read hides the card.
    return undefined;
  }
}
