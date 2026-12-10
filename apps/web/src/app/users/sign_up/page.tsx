import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import { signInRoutingHintFromSearch } from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import { utsSignInEntry } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';
import { utsStartPath } from '@/lib/auth/uts-start-path';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { NextAuthSignInPage } from '@/components/auth/NextAuthSignInPage';
import { AuthErrorNotification } from '@/components/auth/AuthErrorNotification';
import { BlockedNotification } from '@/components/auth/BlockedNotification';
import { SIGNUP_STEP_UP_METHODS_PARAM } from '@/lib/auth/redirect-urls';
import { Button } from '@/components/ui/button';
import React from 'react';

/**
 * The account-creation entry. Where the deployment serves UTS browser sessions it starts a UTS
 * sign-in with `mode=signup`, so a new visitor sees "Create your Kilo account" and the create card
 * after their provider or email proof. Otherwise the NextAuth create form stays, so the page keeps
 * working when UTS browser sessions are off. A live session redirects into the app, and a
 * cross-site arrival gets this page's own Continue action, exactly like `/users/sign_in`.
 */
export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<NextAppSearchParams>;
}) {
  const params = await searchParams;
  const headersList = await headers();
  const entry = await utsSignInEntry(headersList.get('cookie'), params.uts === '1');
  if (entry.surface === 'nextauth') {
    return NextAuthSignInPage({ searchParams: Promise.resolve({ ...params, signup: 'true' }) });
  }

  if (entry.alreadySignedIn && params.reauth === undefined && params.uts !== '1') {
    const state = await getBrowserSessionState();
    if (state.status === 'signed_in') redirect(getSignInCallbackUrl({ ...params, signup: 'true' }));
  }

  const hint = signInRoutingHintFromSearch(params);
  const startPath = utsStartPath({ ...params, signup: 'true' }, hint, 'signup');

  if (params.error !== undefined) {
    const errorCode = typeof params.error === 'string' ? params.error : '';
    if (errorCode === 'BLOCKED') {
      return (
        <AuthPageLayout>
          <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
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
            The sign-up did not finish.
          </h1>
          {nonRetryable ? (
            <>
              <p className="text-muted-foreground mb-6 text-sm">
                Your account is unchanged. This sign-up method cannot continue. Try a different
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
                    <Link href={startPath}>Start the sign-up again</Link>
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
                Your account is unchanged. Start the sign-up again to continue.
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

  const fetchSite = headersList.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return (
      <AuthPageLayout>
        <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
          <h1 className="text-foreground mb-2 text-3xl font-bold tracking-tight">
            Create your Kilo account.
          </h1>
          <p className="text-muted-foreground mb-6 text-sm">Finish signing up from this page.</p>
          <Button asChild>
            <Link href={startPath}>Continue to Kilo</Link>
          </Button>
        </div>
      </AuthPageLayout>
    );
  }

  redirect(startPath);
}
