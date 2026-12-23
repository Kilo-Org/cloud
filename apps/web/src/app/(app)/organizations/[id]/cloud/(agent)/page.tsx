import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import {
  getCloudContextAuth,
  getCloudUserOrRedirect,
} from '@/components/cloud-agent-next/server/request-auth';
import { NewSessionPanel } from '@/components/cloud-agent-next/NewSessionPanel';

export default async function OrganizationCloudPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const organizationId = decodeURIComponent(id);
  const { resolvedAuth } = await getCloudContextAuth();
  const user = await getCloudUserOrRedirect(
    `/users/sign_in?callbackPath=${encodeURIComponent(`/organizations/${organizationId}/cloud`)}`
  );

  return (
    <OrganizationByPageLayout
      params={params}
      resolvedAuth={resolvedAuth}
      render={({ organization }) => (
        <NewSessionPanel userId={user.id} organizationId={organization.id} />
      )}
    />
  );
}
