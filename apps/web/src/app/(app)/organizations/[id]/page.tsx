import { OrganizationDashboard } from '@/components/organizations/OrganizationDashboard';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { TOPUP_AMOUNT_QUERY_STRING_KEY } from '@kilocode/web-shared/lib/organizations/constants';
import { isOrgAutoTopUpFeatureEnabled } from '@/lib/organizations/organization-auto-top-up';
import { isKiloEncryptEnabled } from '@/lib/organizations/kilo-encrypt';
import { AccountCredentialsCard } from '@/components/auth/AccountCredentialsCard';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import { credentialIssuer } from '@kilocode/web-shared/lib/uts-bff/credential-issuer';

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
  return access.success ? (
    <AccountCredentialsCard orgId={organizationId} key={organizationId} allowCreate={allowCreate} />
  ) : null;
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
