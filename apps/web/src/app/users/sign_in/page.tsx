import { allow_fake_login } from '@kilocode/web-shared/lib/constants';
import { utsBrowserSessionEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { getAuthPageProps } from '@/lib/auth/auth-page-wrapper';
import { guidedLegacyReturn } from '@/lib/auth/guided-migration-config';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { SignInForm } from '@/components/auth/SignInForm';
import React from 'react';

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string>>;
}) {
  const { params, error, accountMismatch } = await getAuthPageProps(searchParams);
  const ssoMode = params['sso'] === 'true' || !!params['domain'];
  const isSignUp = params['signup'] === 'true';
  const checkPasskeyBrowserSession =
    !ssoMode &&
    !isSignUp &&
    params['callbackPath'] === undefined &&
    params['source'] === undefined &&
    utsBrowserSessionEnvironment() !== null;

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
          checkPasskeyBrowserSession={checkPasskeyBrowserSession}
          guidedPreviousSignIn={guidedLegacyReturn(params.callbackPath) !== null}
        />
      </div>
    </AuthPageLayout>
  );
}
