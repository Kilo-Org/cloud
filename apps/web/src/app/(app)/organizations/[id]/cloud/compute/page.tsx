import { notFound, redirect } from 'next/navigation';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';

export default async function OrganizationComputePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      render={({ organization, role, isGlobalAdmin }) => {
        if (!isGlobalAdmin && !canManageOrganization(role)) notFound();
        redirect(`/organizations/${organization.id}/cloud?settings=compute`);
      }}
    />
  );
}
