import { redirect } from 'next/navigation';
import { signInRoutingHintFromSearch } from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import { redirectIfLiveUtsSession } from '@/lib/auth/redirect-live-uts-session';
import { utsStartPath } from '@/lib/auth/uts-start-path';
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

  await redirectIfLiveUtsSession({ ...params, signup: 'true' });

  const hint = signInRoutingHintFromSearch(params);
  const startPath = utsStartPath({ ...params, signup: 'true' }, hint, 'signup');

  if (params.error !== undefined) {
    return <AuthFlowErrorCard params={params} flow="sign-up" startPath={startPath} />;
  }

  redirect(startPath);
}
