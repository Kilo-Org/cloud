import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { OrgSubscriptions } from '@/components/subscriptions/OrgSubscriptions';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { OrganizationPlanSchema } from '@kilocode/web-shared/lib/organizations/organization-types';

export default async function OrganizationSubscriptionsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      roles={ORGANIZATION_BILLING_ROLES}
      render={({ organization }) => {
        const parsedPlan = OrganizationPlanSchema.safeParse(organization.plan);
        return (
          <OrgSubscriptions
            organizationId={organization.id}
            organizationName={organization.name}
            organizationPlan={parsedPlan.success ? parsedPlan.data : 'teams'}
          />
        );
      }}
    />
  );
}
