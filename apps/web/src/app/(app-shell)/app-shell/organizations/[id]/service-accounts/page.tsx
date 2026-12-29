import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { TRPCError } from '@trpc/server';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { loadAppShellOrganization } from '@/lib/app-shell/guards';
import { listOrganizationServiceAccounts } from '@/lib/service-accounts/service-account-service';
import { ShellOutcome } from '../../../components/shell-outcome';
import { ServiceAccountCredentialsShellPanel } from './service-account-credentials-panel';

export const metadata: Metadata = {
  title: 'Service accounts',
  robots: { index: false, follow: false },
};

function sessionOutcome() {
  return (
    <ShellOutcome
      kind="failure"
      title="Start again from the Kilo App"
      description="This page's session has ended. Close this window and start again from the Kilo App."
    />
  );
}

/** The organization's service-account credentials, without billing surfaces. */
export default async function AppShellOrganizationServiceAccountsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const requestHeaders = await headers();
  const { id } = await params;
  const active = await readActiveAppShellSession();
  if (!active) {
    return sessionOutcome();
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

  if (!canManageOrganization(access.role)) {
    return (
      <ShellOutcome
        kind="failure"
        title="Only organization owners and admins can manage service accounts"
        description="Close this window and start again from the Kilo App with an owner or admin account."
      />
    );
  }

  // Enforce the organization's live SSO policy against the shell session's
  // verified browser provenance before checking the browser session or reading
  // service accounts. A legacy shell session carries no provenance, so it is
  // represented as an empty browserSso context and SSO-required organizations
  // fail closed.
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

  const auth = await getUserFromSessionForCredentialIssuance({ requestHeaders });
  if (auth.sessionCheckUnavailable) {
    return (
      <ShellOutcome
        kind="failure"
        title="Kilo could not check this browser"
        description={
          auth.sessionCheckUnavailable.retryAfterSeconds === null
            ? 'Could not check your session. Close this window and start again from the Kilo App.'
            : `Could not check your session. Try again in ${auth.sessionCheckUnavailable.retryAfterSeconds} seconds, or restart from the Kilo App.`
        }
      />
    );
  }
  if (auth.user?.id !== active.user.id || auth.browserSessionFamily !== 'uts') {
    return sessionOutcome();
  }

  const sessionRef = await getCredentialCardReference(active.user.id, auth);
  if (!sessionRef) {
    return sessionOutcome();
  }

  const serviceAccounts = await listOrganizationServiceAccounts(access.organization.id);

  return (
    <>
      <header className="space-y-1">
        <p className="text-muted-foreground text-sm">{access.organization.name}</p>
        <h1 className="text-2xl font-semibold tracking-tight">Service accounts</h1>
      </header>
      {serviceAccounts.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          No service accounts in this organization yet.
        </p>
      ) : (
        <div className="space-y-4">
          {serviceAccounts.map(account => (
            <section key={account.id} className="rounded-md border p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="font-medium">{account.name}</h2>
                <span className="text-muted-foreground text-xs">{account.status}</span>
              </div>
              {account.description ? (
                <p className="text-muted-foreground mt-1 text-sm">{account.description}</p>
              ) : null}
              <ServiceAccountCredentialsShellPanel
                organizationId={access.organization.id}
                botUserId={account.kiloUserId}
                sessionRef={sessionRef}
              />
            </section>
          ))}
        </div>
      )}
    </>
  );
}
