import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { RequestLogsPage } from '@/components/organizations/request-logs/RequestLogsPage';
import { isKiloEncryptEnabled } from '@kilocode/app-shared/organizations';

export default function OrganizationRequestLogsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      fullBleed
      roles={ORGANIZATION_BILLING_ROLES}
      render={({ organization }) => (
        <RequestLogsPage
          scope={{
            kind: 'organization',
            organizationId: organization.id,
            enkryptEnabled: isKiloEncryptEnabled(organization.settings),
          }}
        />
      )}
    />
  );
}
