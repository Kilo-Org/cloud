import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { TRPCError } from '@trpc/server';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { loadAppShellOrganization } from '@/lib/app-shell/guards';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { ShellOutcome } from '../../../components/shell-outcome';
import { AutoRoutingPanel } from './auto-routing-panel';
import { loadOrganizationAutoRoutingForContext } from './auto-routing-loader';

export const metadata: Metadata = {
  title: 'Auto routing',
  robots: { index: false, follow: false },
};

/**
 * The organization's Auto routing page, on its own shell surface. The shell
 * session cookie is the only identity; mode writes and custom router deletes
 * run through server actions that re-check billing-role access, the active
 * subscription or trial, and the organization's SSO policy.
 */
export default async function AppShellOrganizationAutoRoutingPage({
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

  const loaded = await loadOrganizationAutoRoutingForContext({
    user: active.user,
    organizationId: access.organization.id,
    role: access.role,
    requestHeaders: new Headers(await headers()),
  });
  if (!loaded.ok) {
    return (
      <ShellOutcome kind="failure" title="Could not load Auto routing" description={loaded.error} />
    );
  }

  return (
    <>
      <header className="space-y-1">
        <p className="text-muted-foreground text-sm">{access.organization.name}</p>
        <h1 className="text-2xl font-semibold tracking-tight">Auto routing</h1>
      </header>
      <AutoRoutingPanel
        key={access.organization.id}
        organizationId={access.organization.id}
        initialMode={loaded.mode}
        initialRouters={loaded.routers}
        initialCanEdit={loaded.canEdit}
      />
    </>
  );
}
