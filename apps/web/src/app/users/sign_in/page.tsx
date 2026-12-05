import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import { allow_fake_login } from '@kilocode/web-shared/lib/constants';
import {
  signInRoutingHintFromSearch,
  type SignInRoutingHint,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import { utsSignInEntry } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import { getAuthPageProps } from '@/lib/auth/auth-page-wrapper';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { SignInForm } from '@/components/auth/SignInForm';
import { Button } from '@/components/ui/button';
import React from 'react';

/** The NextAuth sign-in form, wherever the ramp keeps this browser on it. */
async function NextAuthSignInPage({
  searchParams,
}: {
  searchParams: Promise<NextAppSearchParams>;
}) {
  const { params, error, accountMismatch } = await getAuthPageProps(searchParams);
  const ssoMode = params['sso'] === 'true' || !!params['domain'];
  const isSignUp = params['signup'] === 'true';

  return (
    <AuthPageLayout>
      <div className="mt-4 flex flex-col items-center">
        <SignInForm
          searchParams={params}
          error={error}
          isSignUp={isSignUp}
          allowFakeLogin={allow_fake_login}
          title={ssoMode ? 'Enterprise SSO' : isSignUp ? 'Create your account' : 'Welcome.'}
          subtitle={
            ssoMode
              ? "Enter your work email address to sign in with your organization's Single Sign-On"
              : isSignUp
                ? 'Sign up to get started'
                : 'Sign in or create an account to get started'
          }
          ssoMode={ssoMode}
          emailOnly={ssoMode}
          accountMismatch={accountMismatch}
        />
      </div>
    </AuthPageLayout>
  );
}

function utsStartPath(params: NextAppSearchParams, hint: SignInRoutingHint | null): string {
  const search = new URLSearchParams({ callbackPath: getSignInCallbackUrl(params) });
  if (hint?.sso) search.set('sso', 'true');
  if (hint?.domain) search.set('domain', hint.domain);
  return `/api/auth/uts/start?${search}`;
}

/**
 * The one browser sign-in entry. Where the deployment serves UTS browser sessions, it goes to
 * `/api/auth/uts/start` for a PKCE authorization flow; otherwise the NextAuth form stays. A browser
 * bound to the UTS family renders the UTS entry, and a live session redirects into the app (no
 * cookie is changed by this GET; the next sign-in rotates the dead handle and retires it on
 * publication). An arrival from another site gets an app-origin Continue action. A UTS error is
 * shown with a retry.
 * Explicit signup uses the Web account creation form, not a fallback for signing in.
 */
export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<NextAppSearchParams>;
}) {
  const params = await searchParams;
  if (params.signup === 'true' || params.entry === 'legacy') {
    return NextAuthSignInPage({ searchParams });
  }
  const headersList = await headers();
  const cookieHeader = headersList.get('cookie');
  const entry = await utsSignInEntry(cookieHeader, params.uts === '1');
  if (entry.surface === 'nextauth') return NextAuthSignInPage({ searchParams });

  // The family binding chooses the UTS surface; only the live read may redirect a signed-in
  // browser into the app. A bound but dead handle renders the UTS entry below: the next sign-in
  // rotates it, and the previous handle is retired by the authority publication on success. No
  // GET clears a cookie. An explicit reauth or the `?uts=1` opt-in skips the redirect.
  if (entry.alreadySignedIn && params.reauth === undefined && params.uts !== '1') {
    const state = await getBrowserSessionState();
    if (state.status === 'signed_in') redirect(getSignInCallbackUrl(params));
  }

  const hint = signInRoutingHintFromSearch(params);
  const startPath = utsStartPath(params, hint);

  if (params.error !== undefined) {
    return (
      <AuthPageLayout>
        <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
          <h1 className="text-foreground mb-2 text-3xl font-bold tracking-tight">
            The sign-in did not finish.
          </h1>
          <p className="text-muted-foreground mb-6 text-sm">
            Your account is unchanged. Start the sign-in again to continue.
          </p>
          <Link className="underline" href={startPath}>
            Start the sign-in again
          </Link>
        </div>
      </AuthPageLayout>
    );
  }

  // The start route admits only app-origin, direct and same-origin submissions. A cross-site
  // navigation keeps its `Sec-Fetch-Site` through the redirect to the start route, so an arrival
  // from another site starts from this page's own Continue link instead.
  const fetchSite = headersList.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return (
      <AuthPageLayout>
        <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
          <h1 className="text-foreground mb-2 text-3xl font-bold tracking-tight">
            Sign in to Kilo.
          </h1>
          <p className="text-muted-foreground mb-6 text-sm">Finish signing in from this page.</p>
          <Button asChild>
            <Link href={startPath}>Continue to Kilo</Link>
          </Button>
        </div>
      </AuthPageLayout>
    );
  }

  redirect(startPath);
}
