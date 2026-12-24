import type { Metadata } from 'next';
import { AccountCredentialsCard } from '@/components/auth/AccountCredentialsCard';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import {
  getCredentialCardReference,
  getSandboxCredentialAccess,
} from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { ShellOutcome } from '../components/shell-outcome';

export const metadata: Metadata = {
  title: 'Personal access tokens',
  robots: { index: false, follow: false },
};

/**
 * Personal access tokens inside the shell. The token API is bound to a live UTS
 * browser session, so the page requires a UTS-bound shell session and its live
 * credential reference, then renders the existing credential card without any
 * sign-in escape or billing surface.
 */
export default async function AppShellPersonalAccessTokensPage() {
  const active = await readActiveAppShellSession();
  if (!active || active.session.utsSessionId === null) {
    return (
      <ShellOutcome
        kind="failure"
        title="Start again from the Kilo App"
        description="This page's session has ended. Close this window and start again from the Kilo App."
      />
    );
  }

  const sessionRef = await getCredentialCardReference(active.user.id);
  if (!sessionRef) {
    return (
      <ShellOutcome
        kind="failure"
        title="Start again from the Kilo App"
        description="This browser session can no longer manage personal access tokens. Close this window and start again from the Kilo App."
      />
    );
  }

  const sandboxAccess = await getSandboxCredentialAccess(active.user.id);

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Personal access tokens</h1>
        <p className="text-muted-foreground text-sm">
          Create, review, and revoke personal access tokens.
        </p>
      </header>
      <AccountCredentialsCard
        key={sessionRef}
        sessionRef={sessionRef}
        canSignIn={false}
        sandboxAccess={sandboxAccess}
      />
    </>
  );
}
