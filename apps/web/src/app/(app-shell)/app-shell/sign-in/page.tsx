import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { allow_fake_login } from '@kilocode/web-shared/lib/constants';
import { getBrowserSessionState, getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  hasNextAuthSessionCookie,
  hasUtsBrowserCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { SIGNIN_BUCKET_HEADER } from '@kilocode/web-shared/lib/uts-bff/browser-signin-bucket';
import { signInRoutingHintFromSearch } from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import {
  readBrowserSignInStage,
  utsCallbackMayPublish,
  utsSignInEntry,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import { SignInForm } from '@/components/auth/SignInForm';
import { UtsSignInButton } from '@/components/auth/UtsSignInButton';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';
import { isAllowedAppShellSignInCallbackPath } from '@/lib/app-shell/shell-paths';
import { ShellOutcome } from '../components/shell-outcome';

export const metadata: Metadata = {
  title: 'Enterprise SSO',
  robots: { index: false, follow: false },
};

/**
 * Device auth runs before the app has a session, so it cannot mint a hand-off token. This is the
 * one shell page that starts from an unauthenticated browser, with a callback path restricted to
 * the shell and device auth. Where `UTS_BROWSER_SESSIONS` does not select UTS it is the NextAuth
 * SSO form, with no marketing aside and no link that leaves the shell, as before; where it does, a
 * button navigates to the UTS sign-in start, which returns to that callback path. Like the SSO
 * form, it renders no link.
 */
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
  if (!isAllowedAppShellSignInCallbackPath(callbackPath)) {
    return (
      <ShellOutcome
        kind="failure"
        title="Start again from the Kilo App"
        description="This sign-in link is not valid. Close this window and start again from the Kilo App."
      />
    );
  }

  const headersList = await headers();
  const cookieHeader = headersList.get('cookie');
  // Without a session cookie the full auth answer is signed out, and its 401 log would fire for
  // every anonymous arrival on a page whose normal state is anonymous.
  if (hasUtsBrowserCookie(cookieHeader) || hasNextAuthSessionCookie(cookieHeader)) {
    const state = await getBrowserSessionState();
    if (state.status === 'unavailable') {
      return (
        <div role="status" className="flex flex-col items-center gap-4 text-center">
          <h1 className="text-2xl font-semibold">Could not check your sign-in</h1>
          <p className="text-muted-foreground">
            {state.retryAfterSeconds === null
              ? 'Reload this page in a moment to try again.'
              : `Reload this page in ${state.retryAfterSeconds} seconds to try again.`}
          </p>
        </div>
      );
    }
    // The stage-0 opt-in converts a NextAuth session only when the flag admits this account to
    // the internal stage; a live UTS session always returns the browser to the app.
    if (state.status === 'signed_in') {
      if (state.family === 'uts' || params.uts !== '1') redirect(callbackPath);
      const auth = await getUserFromAuth({ adminOnly: false });
      const stage = await readBrowserSignInStage();
      if (
        auth.user === null ||
        stage.kind !== 'internal' ||
        !(await utsCallbackMayPublish(stage, auth.user))
      ) {
        redirect(callbackPath);
      }
    }
  }
  const entry = await utsSignInEntry(
    cookieHeader,
    params.uts === '1',
    headersList.get(SIGNIN_BUCKET_HEADER)
  );
  if (entry.surface === 'nextauth') {
    return (
      <div className="flex flex-col items-center">
        <SignInForm
          searchParams={params}
          error={params.error}
          isSignUp={false}
          allowFakeLogin={allow_fake_login}
          title="Enterprise SSO"
          subtitle="Enter your work email address to sign in with your organization's Single Sign-On"
          ssoMode
          emailOnly
          shell
        />
      </div>
    );
  }

  const reconnect = hasNextAuthSessionCookie(headersList.get('cookie'));
  const hint = signInRoutingHintFromSearch(params);

  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <h1 className="text-2xl font-semibold">
        {reconnect ? 'Reconnect to Kilo' : 'Enterprise SSO'}
      </h1>
      <p className="text-muted-foreground">Use your work email to sign in to Kilo.</p>
      <UtsSignInButton
        callbackPath={getSignInCallbackUrl({ ...params, callbackPath, signup: undefined })}
        internal={entry.internal}
        sso={hint?.sso ?? true}
        domain={hint?.domain ?? null}
      >
        {reconnect ? 'Reconnect to Kilo' : 'Continue to Kilo'}
      </UtsSignInButton>
    </div>
  );
}
