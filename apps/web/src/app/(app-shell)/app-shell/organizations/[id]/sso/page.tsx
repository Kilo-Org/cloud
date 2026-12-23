import type { Metadata } from 'next';
import { requireAppShellUser } from '@/lib/app-shell/session';
import { loadAppShellOrganization } from '@/lib/app-shell/guards';
import { organization_sso_domains } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type {
  OrganizationSsoConfigView,
  OrganizationSsoPolicyView,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import { readOrganizationSsoStatus } from '@/lib/organizations/sso-status';
import { eq } from 'drizzle-orm';
import type { SSOSignupOrganization } from '@/components/organizations/SSOSignupCard';
import { AppShellSsoCard } from '../../../components/organization-cards';
import { ShellOutcome } from '../../../components/shell-outcome';

export const metadata: Metadata = {
  title: 'SSO and domain',
  robots: { index: false, follow: false },
};

async function loadInitialSsoConfig(
  organizationId: string
): Promise<OrganizationSsoConfigView | false | undefined> {
  try {
    const read = await readOrganizationSsoStatus(organizationId);
    return read === false ? false : { kind: 'status' as const, ...read.status };
  } catch {
    // Fall back to the client read, whose failure state offers a retry.
    return undefined;
  }
}

/** The organization's SSO card, without the billing surfaces of its dashboard. */
export default async function AppShellOrganizationSsoPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const user = await requireAppShellUser();
  if (!user) {
    return (
      <ShellOutcome
        kind="failure"
        title="Start again from the Kilo App"
        description="This page's session has ended. Close this window and start again from the Kilo App."
      />
    );
  }

  const access = await loadAppShellOrganization(user, id);
  if (!access) {
    return (
      <ShellOutcome
        kind="failure"
        title="No access to this organization"
        description="You are not a member of this organization. Close this window and start again from the Kilo App."
      />
    );
  }

  // A root organization cannot inherit its SSO policy, so its WorkOS status
  // read starts alongside the policy and domain reads.
  const rootSsoConfig =
    access.organization.parent_organization_id === null
      ? loadInitialSsoConfig(access.organization.id)
      : undefined;
  const [ssoPolicy, ssoDomainRows] = await Promise.all([
    resolveEffectiveOrganizationSsoPolicy(access.organization.id),
    db
      .select({ domain: organization_sso_domains.domain })
      .from(organization_sso_domains)
      .where(eq(organization_sso_domains.organization_id, access.organization.id))
      .orderBy(organization_sso_domains.domain),
  ]);
  const effectiveSsoPolicy: OrganizationSsoPolicyView =
    ssoPolicy.status === 'required'
      ? {
          required: true,
          source: ssoPolicy.source,
          domains: ssoPolicy.domains,
          configurationError: false,
        }
      : {
          required: false,
          source: null,
          domains: [],
          configurationError: ssoPolicy.status === 'misconfigured',
        };
  const organization: SSOSignupOrganization = {
    id: access.organization.id,
    sso_domains: ssoDomainRows.map(row => row.domain),
    effectiveSsoPolicy,
  };

  let initialSsoConfig = rootSsoConfig ? await rootSsoConfig : undefined;
  if (!rootSsoConfig && effectiveSsoPolicy.source !== 'direct_parent') {
    initialSsoConfig = await loadInitialSsoConfig(organization.id);
  }

  return (
    <>
      <header className="space-y-1">
        <p className="text-muted-foreground text-sm">{access.organization.name}</p>
        <h1 className="text-2xl font-semibold tracking-tight">SSO and domain</h1>
      </header>
      <AppShellSsoCard
        organization={organization}
        role={access.role}
        initialSsoConfig={initialSsoConfig}
      />
    </>
  );
}
