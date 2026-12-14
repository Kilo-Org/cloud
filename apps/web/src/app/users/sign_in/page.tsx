import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import { signInRoutingHintFromSearch } from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import {
  hasUtsBrowserCookie,
  SessionCheckUnavailableError,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';
import { utsStartPath } from '@/lib/auth/uts-start-path';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { AuthFlowErrorCard } from '@/components/auth/AuthFlowErrorCard';
import { NextAuthSignInPage } from '@/components/auth/NextAuthSignInPage';
import SignUpPage from '@/app/users/sign_up/page';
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

/**
 * The one browser sign-in entry. Where the deployment serves UTS browser sessions, it goes to
 * `/api/auth/uts/start` for a PKCE authorization flow; otherwise the NextAuth form stays. A browser
 * bound to the UTS family renders the UTS entry, and a live session redirects into the app (no
 * cookie is changed by this GET; the next sign-in rotates the dead handle and retires it on
 * publication). Every other arrival redirects straight to the start route, which owns the single
 * Continue page an untrusted cross-site arrival needs. A UTS error is shown with a retry.
 * `?signup=true` hands the request, error bounce included, to the account-creation entry, so an
 * explicit sign-up reaches the same UTS create flow and error card as `/users/sign_up` and keeps
 * the NextAuth create form as the fallback.
 */
export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<NextAppSearchParams>;
}) {
  const params = await searchParams;
  if (params.signup === 'true') return SignUpPage({ searchParams: Promise.resolve(params) });
  const localSignOut = params[SIGN_OUT_SCOPE_PARAM] === LOCAL_SIGN_OUT_SCOPE;
  const headersList = await headers();
  const cookieHeader = headersList.get('cookie');
  if (!servesUtsBrowserSignIn()) {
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

  // Only a browser that carries a UTS cookie can name a session, so only it pays for the read.
  // A live session returns to the app; an explicit reauth or the `?uts=1` opt-in skips the
  // redirect. A bound but dead handle renders the UTS entry below: the next sign-in rotates it,
  // and the previous handle is retired by the authority publication on success. No GET clears a
  // cookie.
  if (hasUtsBrowserCookie(cookieHeader) && params.reauth === undefined && params.uts !== '1') {
    const state = await getBrowserSessionState();
    if (state.status === 'unavailable')
      throw new SessionCheckUnavailableError(state.retryAfterSeconds);
    if (state.status === 'signed_in') redirect(getSignInCallbackUrl(params));
  }

  const hint = signInRoutingHintFromSearch(params);
  const startPath = utsStartPath(params, hint);

  if (params.error !== undefined) {
    return (
      <AuthFlowErrorCard
        params={params}
        flow="sign-in"
        startPath={startPath}
        notice={localSignOut ? <LocalSignOutNotice /> : undefined}
      />
    );
  }

  if (localSignOut) {
    return (
      <AuthPageLayout>
        <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
          <LocalSignOutNotice />
          <h1 className="text-foreground mb-2 text-3xl font-bold tracking-tight">
            Sign in to Kilo.
          </h1>
          <p className="text-muted-foreground mb-6 text-sm">Continue to sign in again.</p>
          <div className="flex flex-col items-center gap-3">
            <Button asChild>
              <Link href={startPath}>Continue to Kilo</Link>
            </Button>
            <Link className="underline" href="/">
              Return to Kilo
            </Link>
          </div>
        </div>
      </AuthPageLayout>
    );
  }

  redirect(startPath);
}
