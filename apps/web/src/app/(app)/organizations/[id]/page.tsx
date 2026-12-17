import { OrganizationDashboard } from '@/components/organizations/OrganizationDashboard';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { TOPUP_AMOUNT_QUERY_STRING_KEY } from '@kilocode/web-shared/lib/organizations/constants';
import { isOrgAutoTopUpFeatureEnabled } from '@/lib/organizations/organization-auto-top-up';
import { isKiloEncryptEnabled } from '@/lib/organizations/kilo-encrypt';
import { isLocalSessionSyncPolicyAvailable } from '@/lib/organizations/local-session-sync-policy';

export default async function OrganizationByIdPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string>>;
}) {
  const { id: organizationId } = await params;
  const search = new URLSearchParams(await searchParams);
  const topupAmount = Number.parseFloat(search.get(TOPUP_AMOUNT_QUERY_STRING_KEY) || '0') || 0;
  const isAutoTopUpEnabled = await isOrgAutoTopUpFeatureEnabled(organizationId);
  const showLocalSessionSync = isLocalSessionSyncPolicyAvailable();

  return (
    <OrganizationByPageLayout
      params={params}
      supportRead="/organizations/[id]"
      render={({ role, organization }) => (
        <OrganizationDashboard
          organizationId={organization.id}
          role={role}
          topupAmount={topupAmount}
          isAutoTopUpEnabled={isAutoTopUpEnabled}
          isGuardrailsEnabled={isKiloEncryptEnabled(organization.settings)}
          showLocalSessionSync={showLocalSessionSync}
        />
      )}
    />
  );
}
