import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { ServiceAccountsManager } from '@/components/organizations/ServiceAccountsManager';
import type { AuthorizedOrgData } from '@/lib/organizations/organization-auth';

async function ServiceAccountsWithSession({
  organizationId,
  auth,
}: {
  organizationId: string;
  auth: AuthorizedOrgData;
}) {
  const sessionRef =
    auth.access.kind === 'member' && canManageOrganization(auth.access.role)
      ? await getCredentialCardReference(auth.user.id, auth)
      : null;
  return <ServiceAccountsManager organizationId={organizationId} sessionRef={sessionRef} />;
}

export default async function OrganizationServiceAccountsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      render={({ role, organization, auth }) =>
        canManageOrganization(role) ? (
          <ServiceAccountsWithSession organizationId={organization.id} auth={auth} />
        ) : (
          <div className="rounded-md border p-6 text-sm text-muted-foreground">
            Only organization owners and admins can manage service accounts.
          </div>
        )
      }
    />
  );
}
