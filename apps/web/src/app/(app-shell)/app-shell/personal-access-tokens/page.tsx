import type { Metadata } from 'next';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import {
  getCredentialCardReference,
  getSandboxCredentialAccess,
} from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { AccountCredentialsCard } from '@/components/auth/AccountCredentialsCard';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { ShellOutcome } from '../components/shell-outcome';

export const metadata: Metadata = {
  title: 'Personal access tokens',
  robots: { index: false, follow: false },
};

/**
 * Personal access token management inside the shell. The token endpoints need
 * the browser's own live UTS session, so the page authenticates the shell
 * session for the account gate and then asks the request's browser session for
 * the credential reference the card posts back. A stale or mismatched browser
 * session receives no reference, and the card never offers a sign-in redirect
 * out of the shell.
 */
export default async function AppShellPersonalAccessTokensPage() {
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

  const [auth, sandboxAccess] = await Promise.all([
    getUserFromSessionForCredentialIssuance(),
    getSandboxCredentialAccess(active.user.id),
  ]);
  const sessionRef = await getCredentialCardReference(active.user.id, auth);

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Personal access tokens</h1>
        <p className="text-muted-foreground text-sm">
          Create, review, and revoke the API tokens that act on your personal account.
        </p>
      </header>
      <AccountCredentialsCard
        key={sessionRef ?? 'sign-in'}
        sessionRef={sessionRef}
        canSignIn={false}
        sandboxAccess={sandboxAccess}
      />
    </>
  );
}
