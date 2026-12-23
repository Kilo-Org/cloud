import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { NewSessionPanel } from '@/components/cloud-agent-next/NewSessionPanel';

export default async function OrganizationCloudPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const organizationId = decodeURIComponent(id);
  const user = await getServerComponentUserOrRedirect(
    `/users/sign_in?callbackPath=${encodeURIComponent(`/organizations/${organizationId}/cloud`)}`
  );

  return (
    <OrganizationByPageLayout
      params={params}
      render={({ organization }) => (
        <NewSessionPanel userId={user.id} organizationId={organization.id} />
      )}
    />
  );
}
