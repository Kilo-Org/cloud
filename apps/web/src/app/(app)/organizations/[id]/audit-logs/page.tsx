import React from 'react';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { OrganizationPlanSchema } from '@kilocode/web-shared/lib/organizations/organization-types';
import { AuditLogsPage } from './AuditLogsPage';

export default async function OrganizationAuditLogsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      render={({ role, organization }) => {
        const parsedPlan = OrganizationPlanSchema.safeParse(organization.plan);
        return (
          <AuditLogsPage
            organizationId={organization.id}
            role={role}
            organizationPlan={parsedPlan.success ? parsedPlan.data : 'teams'}
          />
        );
      }}
    />
  );
}
