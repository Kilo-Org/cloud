import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  getCredentialCardReference,
  getSandboxCredentialAccess,
} from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { AccountCredentialsCard } from '@/components/auth/AccountCredentialsCard';
import { requireAppShellUser } from '@/lib/app-shell/session';
import { prefetchAccountPats } from '@/lib/auth/account-pats-prefetch';
import { ShellOutcome } from '../components/shell-outcome';

export const metadata: Metadata = {
  title: 'Personal access tokens',
  robots: { index: false, follow: false },
};

/**
 * Personal access tokens inside the shell. The token API is bound to a live
 * browser-session handle; this page renders the profile card with sign-in
 * disabled so no link or redirect can leave the shell.
 */
export default async function AppShellPersonalAccessTokensPage() {
  const requestHeaders = await headers();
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

  const auth = await getUserFromAuth({
    adminOnly: false,
    DANGEROUS_allowBlockedUsers: true,
    requestHeaders,
  });
  const sameUser = auth.user?.id === user.id;
  const sessionRef = sameUser ? await getCredentialCardReference(user.id, auth) : null;
  const sandboxAccess = await getSandboxCredentialAccess(user.id);
  const initialKeys = sameUser
    ? await prefetchAccountPats({
        userId: user.id,
        auth,
        sessionRef,
        cookieHeader: requestHeaders.get('cookie'),
      })
    : null;

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Personal access tokens</h1>
        <p className="text-muted-foreground text-sm">
          Create and revoke tokens that grant API access to your account.
        </p>
      </header>
      <AccountCredentialsCard
        key={sessionRef ?? 'sign-in'}
        sessionRef={sessionRef}
        canSignIn={false}
        sandboxAccess={sandboxAccess}
        initialKeys={initialKeys?.keys}
        initialKeysFetchedAt={initialKeys?.fetchedAt}
      />
    </>
  );
}
