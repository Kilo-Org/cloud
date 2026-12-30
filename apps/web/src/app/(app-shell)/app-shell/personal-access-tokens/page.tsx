import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { loadAppShellUser, readAppShellSession } from '@/lib/app-shell/session';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import {
  getCredentialCardReference,
  getSandboxCredentialAccess,
} from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { prefetchAccountPats } from '@/lib/auth/account-pats-prefetch';
import { AccountCredentialsCard } from '@/components/auth/AccountCredentialsCard';
import { ShellOutcome } from '../components/shell-outcome';

export const metadata: Metadata = {
  title: 'Personal access tokens',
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

/**
 * Personal access token management inside the shell. The token API is bound to
 * the browser's live UTS session, so the page verifies the shell session and
 * the browser session belong to the same account before rendering the existing
 * credential card. Sign-in and reauth actions stay disabled so nothing can
 * navigate outside the shell.
 */
export default async function AppShellPersonalAccessTokensPage() {
  const requestHeaders = await headers();
  const shellSession = await readAppShellSession();
  if (!shellSession) {
    return sessionOutcome();
  }

  const cookieHeader = requestHeaders.get('cookie');
  const [lookup, auth] = await Promise.all([
    loadAppShellUser(shellSession, { cookieHeader }),
    getUserFromSessionForCredentialIssuance({ requestHeaders }),
  ]);
  if (lookup.status !== 'active') {
    return sessionOutcome();
  }
  if (auth.sessionCheckUnavailable) {
    return sessionUnavailableOutcome(auth.sessionCheckUnavailable.retryAfterSeconds);
  }
  if (auth.user?.id !== lookup.user.id || auth.browserSessionFamily !== 'uts') {
    return sessionOutcome();
  }

  const sessionRef = await getCredentialCardReference(lookup.user.id, auth);
  if (!sessionRef) {
    return sessionOutcome();
  }

  const [sandboxAccess, initialKeys] = await Promise.all([
    getSandboxCredentialAccess(lookup.user.id),
    prefetchAccountPats({
      userId: lookup.user.id,
      auth,
      sessionRef,
      cookieHeader,
    }),
  ]);

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Personal access tokens</h1>
        <p className="text-muted-foreground text-sm">
          Create, copy, and revoke tokens for the Kilo API.
        </p>
      </header>
      <AccountCredentialsCard
        key={sessionRef}
        sessionRef={sessionRef}
        canSignIn={false}
        sandboxAccess={sandboxAccess}
        personalAccountDisabled={auth.user.personal_account_disabled}
        initialKeys={initialKeys?.keys}
        initialKeysFetchedAt={initialKeys?.fetchedAt}
      />
    </>
  );
}
