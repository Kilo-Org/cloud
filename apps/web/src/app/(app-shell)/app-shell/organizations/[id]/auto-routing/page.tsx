import type { Metadata } from 'next';
import { headers } from 'next/headers';
import {
  APP_SHELL_ORGANIZATION_AUTH_FAILURE_COPY,
  authorizeAppShellOrganization,
} from '@/lib/app-shell/guards';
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
  const authorization = await authorizeAppShellOrganization(id);
  if (!authorization.ok) {
    const copy = APP_SHELL_ORGANIZATION_AUTH_FAILURE_COPY[authorization.reason];
    return <ShellOutcome kind="failure" title={copy.title} description={copy.description} />;
  }

  const { active, access } = authorization;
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
