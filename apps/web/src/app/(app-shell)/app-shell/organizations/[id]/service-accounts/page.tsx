import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { TRPCError } from '@trpc/server';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { loadAppShellOrganization } from '@/lib/app-shell/guards';
import { appShellHandoffStartPath } from '@/lib/app-shell/shell-paths';
import { utsStartHref } from '@/lib/auth/uts-start-path';
import { listOrganizationServiceAccounts } from '@/lib/service-accounts/service-account-service';
import { Button } from '@/components/ui/button';
import { ShellOutcome } from '../../../components/shell-outcome';
import { ServiceAccountCredentialsShell } from './service-account-credentials-shell';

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

function sessionUnavailableOutcome(retryAfterSeconds: number | null) {
  return (
    <div role="status" className="flex flex-col items-center gap-4 text-center">
      <h1 className="text-2xl font-semibold">Kilo could not check this browser</h1>
      <p className="text-muted-foreground">
        {retryAfterSeconds === null
          ? 'Could not check your session. Try again in a moment.'
          : `Could not check your session. Try again in ${retryAfterSeconds} seconds.`}
      </p>
    </div>
  );
}

function ssoStepUpOutcome(action: string) {
  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <h1 className="text-2xl font-semibold">SSO sign-in required</h1>
      <p className="text-muted-foreground">
        This organization requires SSO sign-in to manage service accounts.
      </p>
      <form method="POST" action={action}>
        <Button type="submit">Sign in with SSO</Button>
      </form>
    </div>
  );
}

/**
 * Organization service-account credential management inside the shell. The
 * credential routes are bound to the browser's live UTS session, so the page
 * verifies the shell session, the organization role gate, and the browser
 * session belong to the same account before loading the active service
 * accounts. Reauthentication stays inside the shell.
 */
export default async function AppShellOrganizationServiceAccountsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const requestHeaders = await headers();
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
        title="Organization owners and admins only"
        description="Only organization owners and admins can manage service accounts. Close this window and start again from the Kilo App."
      />
    );
  }

  const auth = await getUserFromSessionForCredentialIssuance({ requestHeaders });
  if (auth.sessionCheckUnavailable) {
    return sessionUnavailableOutcome(auth.sessionCheckUnavailable.retryAfterSeconds);
  }
  if (auth.user?.id !== active.user.id || auth.browserSessionFamily !== 'uts') {
    return sessionOutcome();
  }

  const sessionRef = await getCredentialCardReference(active.user.id, auth);

  try {
    await assertOrganizationSso(
      { browserSso: active.browserSso ?? {} },
      access.organization.id.toLowerCase()
    );
  } catch (error) {
    const requiresSso = error instanceof TRPCError && error.code === 'FORBIDDEN';
    if (requiresSso && sessionRef) {
      return ssoStepUpOutcome(
        utsStartHref({
          callbackPath: appShellHandoffStartPath({
            page: 'organization-service-accounts',
            organizationId: access.organization.id,
          }),
          sso: true,
          reauth: sessionRef,
        })
      );
    }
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

  if (!sessionRef) {
    return sessionOutcome();
  }

  const serviceAccounts = (await listOrganizationServiceAccounts(access.organization.id))
    .filter(account => account.status === 'active')
    .map(account => ({
      id: account.id,
      name: account.name,
      kiloUserId: account.kiloUserId,
    }));

  return (
    <>
      <header className="space-y-1">
        <p className="text-muted-foreground text-sm">{access.organization.name}</p>
        <h1 className="text-2xl font-semibold tracking-tight">Service accounts</h1>
        <p className="text-muted-foreground text-sm">
          Mint and revoke API keys and OIDC trust policies for each active service account.
        </p>
      </header>
      <ServiceAccountCredentialsShell
        key={sessionRef}
        organizationId={access.organization.id}
        sessionRef={sessionRef}
        serviceAccounts={serviceAccounts}
      />
    </>
  );
}
