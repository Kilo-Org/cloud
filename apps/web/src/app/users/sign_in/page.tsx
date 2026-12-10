import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import { signInRoutingHintFromSearch } from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import { utsSignInEntry } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';
import { utsStartPath } from '@/lib/auth/uts-start-path';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { AuthErrorNotification } from '@/components/auth/AuthErrorNotification';
import { BlockedNotification } from '@/components/auth/BlockedNotification';
import { NextAuthSignInPage } from '@/components/auth/NextAuthSignInPage';
import SignUpPage from '@/app/users/sign_up/page';
import { SIGNUP_STEP_UP_METHODS_PARAM } from '@/lib/auth/redirect-urls';
import { LOCAL_SIGN_OUT_SCOPE, SIGN_OUT_SCOPE_PARAM } from '@/lib/auth/sign-out-scope';
import { Button } from '@/components/ui/button';
import React from 'react';

/** The notice a browser-local sign-out leaves for the sign-in page. */
const LOCAL_SIGN_OUT_NOTICE =
  'Signed out of this browser. Sign-out on other browsers was not confirmed.';

/**
 * A sign-out this browser proved had no live server session: it signed out here, but the
 * account's other browsers were not confirmed signed out. The banner says so and stays out of the
 * way; a confirmed global revocation carries no `signout_scope`, so it shows no banner.
 */
function LocalSignOutNotice() {
  return (
    <div
      role="status"
      data-local-sign-out
      className="bg-muted text-foreground mb-4 w-full rounded-md px-4 py-2 text-center text-sm"
    >
      {LOCAL_SIGN_OUT_NOTICE}
    </div>
  );
}

/** The account-creation entry with every attribution parameter, but without the error bounce. */
function signUpRetryPath(params: NextAppSearchParams): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (key === 'error' || typeof value !== 'string' || value === '') continue;
    search.set(key, value);
  }
  return `/users/sign_up${search.size > 0 ? `?${search}` : ''}`;
}

/**
 * The one browser sign-in entry. Where the deployment serves UTS browser sessions, it goes to
 * `/api/auth/uts/start` for a PKCE authorization flow; otherwise the NextAuth form stays. A browser
 * bound to the UTS family renders the UTS entry, and a live session redirects into the app (no
 * cookie is changed by this GET; the next sign-in rotates the dead handle and retires it on
 * publication). An arrival from another site gets an app-origin Continue action. A UTS error is
 * shown with a retry.
 * `?signup=true` hands a fresh request to the account-creation entry, so an explicit sign-up
 * reaches the same UTS create flow as `/users/sign_up` and keeps the NextAuth create form as the
 * fallback. An error bounce keeps the specific error guidance and offers the sign-up again.
 */
export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<NextAppSearchParams>;
}) {
  const params = await searchParams;
  const localSignOut = params[SIGN_OUT_SCOPE_PARAM] === LOCAL_SIGN_OUT_SCOPE;
  const headersList = await headers();
  const cookieHeader = headersList.get('cookie');
  const entry = await utsSignInEntry(cookieHeader, params.uts === '1');
  if (params.signup === 'true') {
    // The rollback surface keeps NextAuth's own create form and inline error recovery.
    if (entry.surface === 'nextauth') return NextAuthSignInPage({ searchParams });
    if (params.error === undefined) return SignUpPage({ searchParams });
    const error = typeof params.error === 'string' ? params.error : 'SIGN-IN-UNFINISHED';
    const stepUpMethods = params[SIGNUP_STEP_UP_METHODS_PARAM];
    return (
      <AuthPageLayout>
        <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
          <AuthErrorNotification
            error={error}
            stepUpMethods={typeof stepUpMethods === 'string' ? stepUpMethods : undefined}
          />
          <h1 className="text-foreground mb-2 text-3xl font-bold tracking-tight">
            Create your Kilo account.
          </h1>
          <p className="text-muted-foreground mb-6 text-sm">
            Your account is unchanged. Start the sign-up again to continue.
          </p>
          <Link className="underline" href={signUpRetryPath(params)}>
            Start the sign-up again
          </Link>
        </div>
      </AuthPageLayout>
    );
  }
  if (entry.surface === 'nextauth') {
    const nextAuthPage = await NextAuthSignInPage({ searchParams });
    // The rollback surface renders NextAuth's own form; the notice sits above it, outside its
    // layout, so the form itself is unchanged.
    return localSignOut ? (
      <div>
        <LocalSignOutNotice />
        {nextAuthPage}
      </div>
    ) : (
      nextAuthPage
    );
  }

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
    const errorCode = typeof params.error === 'string' ? params.error : '';
    if (errorCode === 'BLOCKED') {
      return (
        <AuthPageLayout>
          <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
            {localSignOut && <LocalSignOutNotice />}
            <BlockedNotification />
          </div>
        </AuthPageLayout>
      );
    }
    const appError = [
      'BLOCKED',
      'DIFFERENT-OAUTH',
      'ACCOUNT-ALREADY-LINKED',
      'PROVIDER-ALREADY-LINKED',
      'LINKING-FAILED',
      'USER-NOT-FOUND',
      'UNKNOWN-ERROR',
      'TURNSTILE_REQUIRED',
      'SYSTEM_ERROR',
      'INVALID_VERIFICATION',
      'IP_MISMATCH',
      'SIGNUP-RATE-LIMITED',
      'SIGNUP-STEP-UP',
      'SIGNUP-UNAVAILABLE',
      'EMAIL-ALREADY-USED',
      'EMAIL-SIGNUP-DISABLED',
      'ADMISSION_REQUIRED',
      'SSO_ERROR',
      'EMAIL-REQUIRED',
      'SIGN-IN-METHOD-SSO-REQUIRED',
    ].includes(errorCode);
    const retryableAppError =
      appError &&
      [
        'LINKING-FAILED',
        'UNKNOWN-ERROR',
        'SYSTEM_ERROR',
        'SIGNUP-RATE-LIMITED',
        'SIGNUP-UNAVAILABLE',
      ].includes(errorCode);
    const nonRetryable =
      (appError && !retryableAppError) ||
      [
        'AccessDenied',
        'access_denied',
        'Configuration',
        'Verification',
        'AccountRefused',
        'account_refused',
        'ACCOUNT-DELETED',
      ].includes(errorCode);
    return (
      <AuthPageLayout>
        <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
          {localSignOut && <LocalSignOutNotice />}
          {appError && (
            <AuthErrorNotification
              error={errorCode}
              stepUpMethods={
                typeof params[SIGNUP_STEP_UP_METHODS_PARAM] === 'string'
                  ? params[SIGNUP_STEP_UP_METHODS_PARAM]
                  : undefined
              }
            />
          )}
          <h1 className="text-foreground mb-2 text-3xl font-bold tracking-tight">
            The sign-in did not finish.
          </h1>
          {nonRetryable ? (
            <>
              <p className="text-muted-foreground mb-6 text-sm">
                Your account is unchanged. This sign-in method cannot continue. Try a different
                sign-in method, contact your organization admin if your organization requires SSO,
                or return home.
              </p>
              <div className="flex flex-col items-center gap-3">
                {errorCode === 'BLOCKED' ? (
                  <Button asChild>
                    <Link href="/">Return to Kilo</Link>
                  </Button>
                ) : (
                  <Button asChild>
                    <Link href={startPath}>Start the sign-in again</Link>
                  </Button>
                )}
                {errorCode !== 'BLOCKED' && (
                  <Link className="underline" href="/">
                    Return to Kilo
                  </Link>
                )}
              </div>
            </>
          ) : (
            <>
              <p className="text-muted-foreground mb-6 text-sm">
                Your account is unchanged. Start the sign-in again to continue.
              </p>
              <div className="flex flex-col items-center gap-3">
                <Button asChild>
                  <Link href={startPath}>Try again</Link>
                </Button>
                <Link className="underline" href="/">
                  Return to Kilo
                </Link>
              </div>
            </>
          )}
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
          {localSignOut && <LocalSignOutNotice />}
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

  // A browser-local sign-out has no session to redirect: it shows what was not confirmed, then
  // starts the fresh sign-in from this page's own Continue action.
  if (localSignOut) {
    return (
      <AuthPageLayout>
        <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
          <LocalSignOutNotice />
          <h1 className="text-foreground mb-2 text-3xl font-bold tracking-tight">
            Sign in to Kilo.
          </h1>
          <p className="text-muted-foreground mb-6 text-sm">Continue to sign in again.</p>
          <Button asChild>
            <Link href={startPath}>Continue to Kilo</Link>
          </Button>
        </div>
      </AuthPageLayout>
    );
  }

  redirect(startPath);
}
