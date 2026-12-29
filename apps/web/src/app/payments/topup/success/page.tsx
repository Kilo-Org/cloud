import React from 'react';
import { redirect } from 'next/navigation';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { readPaymentReturnUrl } from '@/lib/payment-return-url';
import { getRedirectUrl } from './redirect-url';
import { fetchTopUpTransactionForStripeSession } from './session-lookup';
import TopUpSuccessClient from './TopUpSuccessClient';

export default async function TopUpSuccessPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const origin = Array.isArray(params.origin) ? params.origin[0] : params.origin;
  if (origin === 'extension') {
    redirect('/sign-in-to-editor?path=profile');
  }

  const returnUrl = await readPaymentReturnUrl();
  if (returnUrl) {
    redirect(getRedirectUrl(undefined, returnUrl));
  }

  const { auth } = await getServerComponentUserOrRedirect();
  const sessionIdParam = params.session_id;
  const sessionId = Array.isArray(sessionIdParam)
    ? (sessionIdParam[0] ?? '')
    : (sessionIdParam ?? '');
  const lookup = await fetchTopUpTransactionForStripeSession(sessionId, {
    resolvedAuth: auth,
    requestMethod: 'GET',
  }).catch(() => ({ status: 'pending' as const }));

  if (lookup.status === 'found') {
    redirect(getRedirectUrl(lookup.transaction, null));
  }
  if (lookup.status === 'unavailable') {
    redirect(getRedirectUrl(undefined, null));
  }

  return <TopUpSuccessClient returnUrl={returnUrl} initialAttempt={1} />;
}
