import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { ServiceAccountsManager } from '@/components/organizations/ServiceAccountsManager';

export default async function OrganizationServiceAccountsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      render={async ({ role, organization, user }) => {
        if (role !== 'owner' && role !== 'admin') {
          return (
            <div className="rounded-md border p-6 text-sm text-muted-foreground">
              Only organization owners and admins can manage service accounts.
            </div>
          );
        }
        const sessionRef = await getCredentialCardReference(user.id);
        return <ServiceAccountsManager organizationId={organization.id} sessionRef={sessionRef} />;
      }}
    />
  );
}
