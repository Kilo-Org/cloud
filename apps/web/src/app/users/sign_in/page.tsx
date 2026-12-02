import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import { firstPartyClient, KILO_WEB_CLIENT_ID } from '@kilocode/uts-contracts';
import { utsBrowserSessionEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { Button } from '@/components/ui/button';
import React from 'react';

/**
 * The one browser sign-in entry. A deployment that serves UTS browser sessions sends the browser
 * straight to `/api/auth/uts/start`, which starts the existing PKCE authorization flow; no prior
 * Web session is required and NextAuth is not a fallback. An arrival from another site gets an
 * app-origin Continue action, because the start route admits only app-origin and direct
 * navigations. An error the UTS callback returned is shown with a retry, never a NextAuth form. A
 * deployment without a registered UTS callback (a Vercel preview) has no browser sign-in, so it
 * says so and links to the canonical app.
 */
function canonicalAppOrigin(): string {
  const registered = firstPartyClient(KILO_WEB_CLIENT_ID);
  if (registered?.kind !== 'confidential_web') return 'https://app.kilo.ai';
  const [redirectUri] = registered.redirectUris.production;
  return redirectUri === undefined ? 'https://app.kilo.ai' : new URL(redirectUri).origin;
}

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<NextAppSearchParams>;
}) {
  const params = await searchParams;

  if (utsBrowserSessionEnvironment() === null) {
    return (
      <AuthPageLayout>
        <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
          <h1 className="text-foreground mb-2 text-3xl font-bold tracking-tight">
            Sign-in is unavailable here.
          </h1>
          <p className="text-muted-foreground mb-6 text-sm">
            This preview deployment has no browser sign-in. Continue on the Kilo app instead.
          </p>
          <Link className="underline" href={canonicalAppOrigin()}>
            Open app.kilo.ai
          </Link>
        </div>
      </AuthPageLayout>
    );
  }

  const startPath = `/api/auth/uts/start?${new URLSearchParams({
    callbackPath: getSignInCallbackUrl(params),
  })}`;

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

  // The start route admits only app-origin and direct navigations. A cross-site navigation keeps
  // its `Sec-Fetch-Site` through the redirect to the start route, so an arrival from another site
  // starts from this page's own Continue link instead.
  const fetchSite = (await headers()).get('sec-fetch-site');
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
