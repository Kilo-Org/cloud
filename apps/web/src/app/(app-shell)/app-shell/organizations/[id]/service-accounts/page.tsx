import type { Metadata } from 'next';
import { TRPCError } from '@trpc/server';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { loadAppShellOrganization } from '@/lib/app-shell/guards';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { ShellOutcome } from '../../../components/shell-outcome';
import { ServiceAccountsPanel } from './service-accounts-panel';
import { loadOrganizationServiceAccounts } from './actions';

export const metadata: Metadata = {
  title: 'Service accounts',
  robots: { index: false, follow: false },
};

/**
 * The organization's service accounts page, on its own shell surface. The shell
 * session cookie is the only identity; listing and account lifecycle writes run
 * through server actions that re-check membership, the organization SSO policy,
 * and the owner/admin role. Credential management stays on the full browser
 * session, so this page only names that boundary and never mints a key.
 */
export default async function AppShellOrganizationServiceAccountsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const active = await readActiveAppShellSession();
  if (!active) {
    return (
      <ShellOutcome
        kind="failure"
        title="Start again from the Kilo App"
        description="This page's session has ended. Close this window and start again from the Kilo App."
      />
    );
  }

  const access = await loadAppShellOrganization(active.user, id);
  if (!access) {
    return (
      <ShellOutcome
        kind="failure"
        title="No access to this organization"
        description="You are not a member of this organization. Close this window and start again from the Kilo App."
      />
    );
  }

  try {
    await assertOrganizationSso(
      { browserSso: active.browserSso ?? {} },
      access.organization.id.toLowerCase()
    );
  } catch (error) {
    const requiresSso = error instanceof TRPCError && error.code === 'FORBIDDEN';
    return (
      <ShellOutcome
        kind="failure"
        title={requiresSso ? 'SSO sign-in required' : 'Could not verify organization access'}
        description={
          requiresSso
            ? 'This organization requires SSO sign-in. Close this window and start again from the Kilo App.'
            : 'The organization sign-in requirement could not be verified. Close this window and try again from the Kilo App.'
        }
      />
    );
  }

  if (!canManageOrganization(access.role)) {
    return (
      <ShellOutcome
        kind="failure"
        title="Organization owners and admins only"
        description="Only organization owners and admins can manage service accounts."
      />
    );
  }

  const loaded = await loadOrganizationServiceAccounts({ organizationId: access.organization.id });
  if (!loaded.ok) {
    return (
      <ShellOutcome
        kind="failure"
        title="Could not load service accounts"
        description={loaded.error}
      />
    );
  }

  return (
    <>
      <header className="space-y-1">
        <p className="text-muted-foreground text-sm">{access.organization.name}</p>
        <h1 className="text-2xl font-semibold tracking-tight">Service accounts</h1>
      </header>
      <div className="rounded-md border px-4 py-3 text-sm">
        <p className="font-medium">Bot keys and OIDC credentials</p>
        <p className="text-muted-foreground mt-1">
          Minting or revoking bot keys and OIDC trust policies requires a full browser session.
          Manage those credentials in the full Kilo web app from a browser.
        </p>
      </div>
      <ServiceAccountsPanel
        key={access.organization.id}
        organizationId={access.organization.id}
        initialAccounts={loaded.accounts}
      />
    </>
  );
}
