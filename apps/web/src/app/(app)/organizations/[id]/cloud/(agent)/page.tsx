import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { NewSessionPanel } from '@/components/cloud-agent-next/NewSessionPanel';

export default async function OrganizationCloudPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      render={({ organization, auth }) => (
        <NewSessionPanel userId={auth.user.id} organizationId={organization.id} />
      )}
    />
  );
}
