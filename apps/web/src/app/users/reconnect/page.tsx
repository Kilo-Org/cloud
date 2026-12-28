import React from 'react';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import {
  hasNextAuthSessionCookie,
  hasUtsBrowserCookie,
  SessionCheckUnavailableError,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import getSignInCallbackUrl, { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';

/**
 * The one-tap reconnect for a browser that holds only the retired NextAuth credential. The page
 * answers presence with `hasNextAuthSessionCookie` and never decodes or authorizes that cookie;
 * the button starts the same UTS sign-in as every other entry, and the successful callback
 * expires every NextAuth session cookie the request carried.
 */
export default async function ReconnectPage({
  searchParams,
}: {
  searchParams: Promise<NextAppSearchParams>;
}) {
  const params = await searchParams;
  const callbackPath =
    typeof params.callbackPath === 'string' && isValidCallbackPath(params.callbackPath)
      ? params.callbackPath
      : '/';
  const cookieHeader = (await headers()).get('cookie');
  if (!servesUtsBrowserSignIn()) redirect('/users/sign_in');

  const hasLegacyCookie = hasNextAuthSessionCookie(cookieHeader);
  if (!hasLegacyCookie || hasUtsBrowserCookie(cookieHeader)) {
    const state = await getBrowserSessionState();
    if (state.status === 'unavailable')
      throw new SessionCheckUnavailableError(state.retryAfterSeconds);
    if (state.status === 'signed_in') redirect(callbackPath);
  }
  if (!hasLegacyCookie) redirect('/users/sign_in');

  const startPath = `/api/auth/uts/start?${new URLSearchParams({
    callbackPath: getSignInCallbackUrl(params),
  })}`;
  return (
    <AuthPageLayout>
      <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
        <h1 className="text-foreground mb-2 text-3xl font-bold tracking-tight">
          Reconnect to Kilo.
        </h1>
        <p className="text-muted-foreground mb-6 text-sm">
          This browser still has an older sign-in. Kilo no longer uses it. Reconnect once with the
          Kilo sign-in, and the older session is removed.
        </p>
        <Link
          className="bg-foreground text-background inline-flex h-10 items-center rounded-md px-5 text-sm font-medium"
          href={startPath}
        >
          Reconnect to Kilo
        </Link>
      </div>
    </AuthPageLayout>
  );
}
