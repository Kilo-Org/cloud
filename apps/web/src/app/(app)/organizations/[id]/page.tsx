import { OrganizationDashboard } from '@/components/organizations/OrganizationDashboard';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { TOPUP_AMOUNT_QUERY_STRING_KEY } from '@kilocode/web-shared/lib/organizations/constants';
import { isOrgAutoTopUpFeatureEnabled } from '@/lib/organizations/organization-auto-top-up';
import { isKiloEncryptEnabled } from '@/lib/organizations/kilo-encrypt';
import { isLocalSessionSyncPolicyAvailable } from '@/lib/organizations/local-session-sync-policy';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { AccountCredentialsCard } from '@/components/auth/AccountCredentialsCard';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';

async function BotKeys({ organizationId }: { organizationId: string }) {
  const access = await getAuthorizedOrgContext(organizationId, ['owner', 'admin'], {
    membershipOnly: true,
    surface: 'server-component',
  });
  if (!access.success) return null;
  const sessionRef = await getCredentialCardReference(access.data.user.id, access.data);
  return (
    <AccountCredentialsCard
      orgId={organizationId}
      key={sessionRef ?? 'sign-in'}
      sessionRef={sessionRef}
      canSignIn={servesUtsBrowserSignIn()}
      utsSetupAllowed
      freshSetupPath="/api/auth/uts/start"
    />
  );
}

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
      supportRead
      allowLocalSessionSyncRestriction={showLocalSessionSync}
      render={({ role, organization, isMember }) => {
        const dashboard = (
          <OrganizationDashboard
            organizationId={organization.id}
            role={role}
            topupAmount={topupAmount}
            isAutoTopUpEnabled={isAutoTopUpEnabled}
            isGuardrailsEnabled={isKiloEncryptEnabled(organization.settings)}
            showLocalSessionSync={showLocalSessionSync}
            canManageLocalSessionSync={isMember && canManageOrganization(role)}
          />
        );
        return role === 'owner' || role === 'admin' ? (
          <div className="space-y-6">
            {dashboard}
            <BotKeys organizationId={organization.id} />
          </div>
        ) : (
          dashboard
        );
      }}
    />
  );
}
