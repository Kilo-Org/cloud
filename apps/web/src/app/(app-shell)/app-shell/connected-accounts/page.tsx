import type { Metadata } from 'next';
import { requireAppShellUser } from '@/lib/app-shell/session';
import { readSearchParam } from '@/lib/app-shell/guards';
import { parseConnectedAccountsCallback } from '@/lib/auth/connected-accounts-callback';
import { CLAUDE_SIGN_IN_CLIENT_ID } from '@kilocode/web-shared/lib/auth/claude/config';
import { LoginMethodsWrapper } from '@/components/profile/LoginMethodsWrapper';
import { APP_SHELL_PREFIX } from '@/lib/app-shell/shell-paths';
import { ShellOutcome } from '../components/shell-outcome';

export const metadata: Metadata = {
  title: 'Connected accounts',
  robots: { index: false, follow: false },
};

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * Lists the sign-in providers inside the shell. Linking and unlinking need the
 * account's browser session and a code emailed to the account, and the shell
 * session is not a browser session, so the page shows the list and points to
 * the web app for changes. A `linked` or `error` parameter is the outcome of a
 * link that ended here.
 */
export default async function AppShellConnectedAccountsPage({ searchParams }: PageProps) {
  const search = await searchParams;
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

  const callback = parseConnectedAccountsCallback({
    linked: readSearchParam(search, 'linked'),
    error: readSearchParam(search, 'error'),
  });

  if (callback.kind !== 'none') {
    const linked = callback.kind === 'success';
    return (
      <ShellOutcome
        kind={linked ? 'success' : 'failure'}
        title={linked ? 'Sign-in method linked' : 'Sign-in method not linked'}
        description={
          linked
            ? 'You can use this method to sign in to Kilo App.'
            : 'The sign-in method was not linked. Close this window and try again from the Kilo App.'
        }
      />
    );
  }

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Connected accounts</h1>
        <p className="text-muted-foreground text-sm">
          Manage your primary email and connected sign-in providers.
        </p>
      </header>
      <LoginMethodsWrapper
        primaryEmail={user.google_user_email}
        callbackPath={`${APP_SHELL_PREFIX}/connected-accounts`}
        shell
        claudeSignInConfigured={Boolean(CLAUDE_SIGN_IN_CLIENT_ID)}
      />
    </>
  );
}
