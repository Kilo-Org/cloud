import { getWorkOsClient } from '@/lib/workos';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  enqueueSsoAuthority,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

const ACTOR = 'system:link-workos';

/**
 * Point a WorkOS organization at an app organization, and resync the SSO tie UTS holds.
 *
 * The WorkOS organization's externalId names its app organization, so moving it changes the SSO
 * meaning of the organization that loses it and of the one that gains it. Each affected
 * organization gets the same `sso-organization` event every SSO writer enqueues: the previous
 * holder is released, and the target syncs its own `sso_domain` (optional SSO when it has none).
 */
export async function linkWorkos(organizationId: string, workosOrgId: string) {
  const org = await getOrganizationById(organizationId);
  if (!org) return null;
  const workos = await getWorkOsClient();
  const previous = (await workos.organizations.getOrganization(workosOrgId)).externalId;
  await workos.organizations.updateOrganization({
    organization: workosOrgId,
    externalId: organizationId,
  });
  await withWebAuthorityWriter(async tx => {
    if (previous && previous !== organizationId) {
      await enqueueSsoAuthority(tx, previous, {
        actor: ACTOR,
        domain: null,
        released: true,
        workosOrganizationId: workosOrgId,
      });
    }
    await enqueueSsoAuthority(tx, organizationId, {
      actor: ACTOR,
      domain: org.sso_domain ?? null,
      released: false,
      workosOrganizationId: workosOrgId,
    });
  });
  return { id: workosOrgId, previousExternalId: previous ?? null };
}
