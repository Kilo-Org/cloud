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
      supportRead="/organizations/[id]/service-accounts"
      render={({ role, organization }) =>
        role === 'owner' || role === 'admin' ? (
          <ServiceAccountsManager organizationId={organization.id} />
        ) : (
          <div className="rounded-md border p-6 text-sm text-muted-foreground">
            Only organization owners and admins can manage service accounts.
          </div>
        )
      }
    />
  );
}
