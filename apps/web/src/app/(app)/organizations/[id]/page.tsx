import { OrganizationDashboard } from '@/components/organizations/OrganizationDashboard';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { TOPUP_AMOUNT_QUERY_STRING_KEY } from '@kilocode/web-shared/lib/organizations/constants';
import { isOrgAutoTopUpFeatureEnabled } from '@/lib/organizations/organization-auto-top-up';
import { isKiloEncryptEnabled } from '@/lib/organizations/kilo-encrypt';
import { AccountCredentialsCard } from '@/components/auth/AccountCredentialsCard';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import { credentialIssuer } from '@kilocode/web-shared/lib/uts-bff/credential-issuer';
import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { utsBrowserSessionEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { browserSessionSetupChoice } from '@/lib/auth/browser-session-cohort-setup';

async function BotKeys({
  organizationId,
  allowCreate,
}: {
  organizationId: string;
  allowCreate: boolean;
}) {
  const access = await getAuthorizedOrgContext(organizationId, ['owner', 'admin'], {
    membershipOnly: true,
    surface: 'server-component',
  });
  if (!access.success) return null;
  const sessionRef = await getCredentialCardReference(access.data.user.id);
  const utsSetup = await browserSessionSetupChoice();
  return (
    <AccountCredentialsCard
      orgId={organizationId}
      key={sessionRef ?? 'sign-in'}
      sessionRef={sessionRef}
      canSignIn={utsBrowserSessionEnvironment() !== null}
      utsSetupAllowed={utsSetup.allowed}
      freshSetupPath={utsSetup.path}
      allowCreate={allowCreate}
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
  const botKeyIssuer = credentialIssuer('bot');

  return (
    <OrganizationByPageLayout
      params={params}
      supportRead
      render={({ role, organization }) => {
        const dashboard = (
          <OrganizationDashboard
            organizationId={organization.id}
            role={role}
            topupAmount={topupAmount}
            isAutoTopUpEnabled={isAutoTopUpEnabled}
            isGuardrailsEnabled={isKiloEncryptEnabled(organization.settings)}
          />
        );
        return botKeyIssuer !== 'legacy' && (role === 'owner' || role === 'admin') ? (
          <div className="space-y-6">
            {dashboard}
            <BotKeys organizationId={organization.id} allowCreate={botKeyIssuer === 'uts'} />
          </div>
        ) : (
          dashboard
        );
      }}
    />
  );
}
