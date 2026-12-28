import { Suspense } from 'react';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { UsageAnalyticsDashboard } from '@/components/usage-analytics/UsageAnalyticsDashboard';
import { isSalesDemoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';

export default async function OrganizationUsageStatsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      supportRead="/organizations/[id]/usage-details"
      fullBleed
      render={({ organization, role, isSupport }) => {
        const isSalesDemo = isSalesDemoOrganizationSettings(organization.settings);
        return (
          <Suspense>
            <UsageAnalyticsDashboard
              context="organization"
              organizationId={organization.id}
              organizationName={organization.name}
              callerRole={role}
              isSupport={isSupport}
              organizationPlan={organization.plan}
              isSalesDemo={isSalesDemo}
              title={`Usage — ${organization.name}`}
            />
          </Suspense>
        );
      }}
    />
  );
}
