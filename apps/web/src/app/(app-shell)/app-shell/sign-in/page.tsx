import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  hasNextAuthSessionCookie,
  throwIfSessionCheckUnavailable,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { Button } from '@/components/ui/button';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';
import { APP_SHELL_PREFIX } from '@/lib/app-shell/shell-paths';
import { ShellOutcome } from '../components/shell-outcome';

export const metadata: Metadata = {
  title: 'Enterprise SSO',
  robots: { index: false, follow: false },
};

/** Device auth starts in a shell without an app session. Keep its return path inside that flow. */
const ALLOWED_CALLBACK_ROOTS = [APP_SHELL_PREFIX, '/device-auth'];

function isAllowedCallbackPath(callbackPath: string | null): callbackPath is string {
  if (!callbackPath) return false;
  return ALLOWED_CALLBACK_ROOTS.some(
    root =>
      callbackPath === root ||
      callbackPath.startsWith(`${root}/`) ||
      callbackPath.startsWith(`${root}?`)
  );
}

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function AppShellSignInPage({ searchParams }: PageProps) {
  const search = await searchParams;
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(search)) {
    const first = Array.isArray(value) ? value[0] : value;
    if (first !== undefined) params[key] = first;
  }

  const callbackPath = validateReturnPath(params.callbackPath ?? '');
  if (!isAllowedCallbackPath(callbackPath)) {
    return (
      <ShellOutcome
        kind="failure"
        title="Start again from the Kilo App"
        description="This sign-in link is not valid. Close this window and start again from the Kilo App."
      />
    );
  }

  const auth = await getUserFromAuth({ adminOnly: false, DANGEROUS_allowBlockedUsers: true });
  throwIfSessionCheckUnavailable(auth);
  const { user } = auth;
  if (user) redirect(callbackPath);

  if (utsBrowserSessionEnvironment() === null) {
    return (
      <ShellOutcome
        kind="failure"
        title="Sign-in is unavailable here"
        description="Close this window and start again from the Kilo App."
      />
    );
  }

  const reconnect = hasNextAuthSessionCookie((await headers()).get('cookie'));
  const startPath = `/api/auth/uts/start?${new URLSearchParams({
    callbackPath: getSignInCallbackUrl({ ...params, callbackPath, signup: undefined }),
  })}`;

  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <h1 className="text-2xl font-semibold">
        {reconnect ? 'Reconnect to Kilo' : 'Enterprise SSO'}
      </h1>
      <p className="text-muted-foreground">Use your work email to sign in to Kilo.</p>
      <Button asChild>
        <a href={startPath}>{reconnect ? 'Reconnect to Kilo' : 'Continue to Kilo'}</a>
      </Button>
    </div>
  );
}
