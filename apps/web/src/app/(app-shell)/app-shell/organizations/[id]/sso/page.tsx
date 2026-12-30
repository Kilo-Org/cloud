import type { Metadata } from 'next';
import {
  APP_SHELL_ORGANIZATION_AUTH_FAILURE_COPY,
  authorizeAppShellOrganization,
} from '@/lib/app-shell/guards';
import { loadOrganizationSsoView } from '@/lib/organizations/organization-sso-view';
import { readOrganizationSsoStatus } from '@/lib/organizations/sso-status';
import type {
  InitialSsoConfig,
  SSOSignupOrganization,
} from '@/components/organizations/SSOSignupCard';
import { AppShellSsoCard } from '../../../components/organization-cards';
import { ShellOutcome } from '../../../components/shell-outcome';

export const metadata: Metadata = {
  title: 'SSO and domain',
  robots: { index: false, follow: false },
};

async function loadInitialSsoConfig(organizationId: string): Promise<InitialSsoConfig | undefined> {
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
  const authorization = await authorizeAppShellOrganization(id);
  if (!authorization.ok) {
    const copy = APP_SHELL_ORGANIZATION_AUTH_FAILURE_COPY[authorization.reason];
    return <ShellOutcome kind="failure" title={copy.title} description={copy.description} />;
  }

  const { access } = authorization;
  // A root organization cannot inherit its SSO policy, so its WorkOS status
  // read starts alongside the policy and domain reads.
  const rootSsoConfig =
    access.organization.parent_organization_id === null
      ? loadInitialSsoConfig(access.organization.id)
      : undefined;
  const ssoView = await loadOrganizationSsoView(access.organization.id);
  const organization: SSOSignupOrganization = { id: access.organization.id, ...ssoView };

  let initialSsoConfig = rootSsoConfig ? await rootSsoConfig : undefined;
  if (!rootSsoConfig && ssoView.effectiveSsoPolicy.source !== 'direct_parent') {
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
