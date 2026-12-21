import { allow_fake_login } from '@kilocode/web-shared/lib/constants';
import { CLAUDE_SIGN_IN_CLIENT_ID } from '@kilocode/web-shared/lib/auth/claude/config';
import { getAuthPageProps } from '@/lib/auth/auth-page-wrapper';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { SignInForm } from '@/components/auth/SignInForm';
import React from 'react';

/**
 * The NextAuth sign-in form, used where the deployment does not serve UTS browser sessions. Both
 * `/users/sign_in` and `/users/sign_up` render it, the latter as the explicit create-account form
 * (`isSignUp`), so the rollback story and the rare fallback share one page.
 */
export async function NextAuthSignInPage({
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
          claudeSignInConfigured={Boolean(CLAUDE_SIGN_IN_CLIENT_ID)}
        />
      </div>
    </AuthPageLayout>
  );
}
