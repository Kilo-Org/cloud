import { OrganizationDashboard } from '@/components/organizations/OrganizationDashboard';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import {
  TOPUP_AMOUNT_QUERY_STRING_KEY,
  TOPUP_TRANSACTION_QUERY_STRING_KEY,
} from '@kilocode/web-shared/lib/organizations/constants';
import { isKiloEncryptEnabled } from '@kilocode/app-shared/organizations';
import { isLocalSessionSyncPolicyAvailable } from '@/lib/organizations/local-session-sync-policy';

export default async function OrganizationByIdPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string>>;
}) {
  const search = new URLSearchParams(await searchParams);
  const topupAmount = Number.parseFloat(search.get(TOPUP_AMOUNT_QUERY_STRING_KEY) || '0') || 0;
  const topupTransactionId = search.get(TOPUP_TRANSACTION_QUERY_STRING_KEY) || undefined;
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
          topupTransactionId={topupTransactionId}
          isGuardrailsEnabled={isKiloEncryptEnabled(organization.settings)}
          showLocalSessionSync={showLocalSessionSync}
          plan={organization.plan}
          parentOrganizationId={organization.parent_organization_id}
        />
      )}
    />
  );
}
