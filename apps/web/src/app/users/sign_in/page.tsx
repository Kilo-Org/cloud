import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import { allow_fake_login } from '@kilocode/web-shared/lib/constants';
import { utsBrowserSessionEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { getAuthPageProps } from '@/lib/auth/auth-page-wrapper';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { SignInForm } from '@/components/auth/SignInForm';
import { Button } from '@/components/ui/button';
import React from 'react';

/** The NextAuth sign-in form, wherever `UTS_BROWSER_SESSIONS` does not select UTS. */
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

/**
 * The one browser sign-in entry. `UTS_BROWSER_SESSIONS` selects the path up front: off (or a
 * deployment without a registered UTS callback, such as a Vercel preview), the NextAuth sign-in
 * form serves exactly as before; on, the browser goes straight to `/api/auth/uts/start`, which
 * starts the PKCE authorization flow, and NextAuth is never a fallback. An arrival from another
 * site gets an app-origin Continue action, because the start route admits only app-origin and
 * direct navigations. An error the UTS callback returned is shown with a retry.
 */
export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<NextAppSearchParams>;
}) {
  if (utsBrowserSessionEnvironment() === null) return NextAuthSignInPage({ searchParams });
  const params = await searchParams;

  // The development fake login stays the development identity method: it starts from the
  // NextAuth form, and its credential callback parks the same legacy confirmation as a
  // returning account, which then mints the UTS browser session.
  if (allow_fake_login && params.fakeUser !== undefined) return NextAuthSignInPage({ searchParams });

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
