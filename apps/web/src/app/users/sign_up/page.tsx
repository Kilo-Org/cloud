import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { signInRoutingHintFromSearch } from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import {
  hasUtsBrowserCookie,
  SessionCheckUnavailableError,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';
import { utsStartPath } from '@/lib/auth/uts-start-path';
import { NextAuthSignInPage } from '@/components/auth/NextAuthSignInPage';
import { AuthFlowErrorCard } from '@/components/auth/AuthFlowErrorCard';
import React from 'react';

/**
 * The account-creation entry. Where the deployment serves UTS browser sessions it starts a UTS
 * sign-in with `mode=signup`, so a new visitor sees "Create your Kilo account" and the create card
 * after their provider or email proof. Otherwise the NextAuth create form stays, so the page keeps
 * working when UTS browser sessions are off. A live session redirects into the app, and every
 * other arrival redirects straight to the start route, which owns the Continue page.
 */
export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<NextAppSearchParams>;
}) {
  const params = await searchParams;
  const headersList = await headers();
  const cookieHeader = headersList.get('cookie');
  if (!servesUtsBrowserSignIn()) {
    return NextAuthSignInPage({ searchParams: Promise.resolve({ ...params, signup: 'true' }) });
  }

  // Only a browser that carries a UTS cookie can name a session, so only it pays for the read. A
  // live session returns to the app; an explicit reauth or the `?uts=1` opt-in skips the redirect.
  if (hasUtsBrowserCookie(cookieHeader) && params.reauth === undefined && params.uts !== '1') {
    const state = await getBrowserSessionState();
    if (state.status === 'unavailable')
      throw new SessionCheckUnavailableError(state.retryAfterSeconds);
    if (state.status === 'signed_in') redirect(getSignInCallbackUrl({ ...params, signup: 'true' }));
  }

  const hint = signInRoutingHintFromSearch(params);
  const startPath = utsStartPath({ ...params, signup: 'true' }, hint, 'signup');

  if (params.error !== undefined) {
    return <AuthFlowErrorCard params={params} flow="sign-up" startPath={startPath} />;
  }

  redirect(startPath);
}
