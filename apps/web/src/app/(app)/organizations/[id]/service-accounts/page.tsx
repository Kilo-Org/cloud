import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { ServiceAccountsManager } from '@/components/organizations/ServiceAccountsManager';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';

async function ServiceAccountsWithSession({ organizationId }: { organizationId: string }) {
  const access = await getAuthorizedOrgContext(organizationId, ['owner', 'admin'], {
    membershipOnly: true,
    surface: 'server-component',
  });
  const sessionRef = access.success
    ? await getCredentialCardReference(access.data.user.id, access.data)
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
      render={({ role, organization }) =>
        role === 'owner' || role === 'admin' ? (
          <ServiceAccountsWithSession organizationId={organization.id} />
        ) : (
          <div className="rounded-md border p-6 text-sm text-muted-foreground">
            Only organization owners and admins can manage service accounts.
          </div>
        )
      }
    />
  );
}
