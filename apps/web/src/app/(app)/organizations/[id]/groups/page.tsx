import { redirect } from 'next/navigation';
import { isOrganizationGroupsEnabled } from '@kilocode/app-shared/organizations';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { OrganizationGroupsPage } from '@/components/organizations/groups/OrganizationGroupsPage';

export default async function GroupsPage({ params }: { params: Promise<{ id: string }> }) {
  return (
    <OrganizationByPageLayout
      params={params}
      render={({ role, organization }) => {
        if (!isOrganizationGroupsEnabled(organization.plan)) {
          redirect(`/organizations/${organization.id}`);
        }
        return (
          <OrganizationGroupsPage
            organizationId={organization.id}
            role={role}
            plan={organization.plan}
          />
        );
      }}
    />
  );
}
