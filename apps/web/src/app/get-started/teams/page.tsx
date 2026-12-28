import { CLAUDE_SIGN_IN_CLIENT_ID } from '@kilocode/web-shared/lib/auth/claude/config';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import { GetStartedPage } from '@/components/auth/GetStartedPage';
import { getAuthPageProps } from '@/lib/auth/auth-page-wrapper';
import { utsStartPath } from '@/lib/auth/uts-start-path';

type GetStartedPageProps = {
  searchParams: Promise<Record<string, string>>;
};

const CALLBACK_PATH = '/organizations/new';

export default async function TeamsGetStartedPage({ searchParams }: GetStartedPageProps) {
  const { params, error, accountMismatch } = await getAuthPageProps(searchParams, CALLBACK_PATH);

  return (
    <GetStartedPage
      title="Get Started with Kilo Teams"
      callbackPath={CALLBACK_PATH}
      searchParams={params}
      error={error}
      accountMismatch={accountMismatch}
      signUpText="Try out Kilo Teams with a 14-day free trial, no credit card required. After you sign up, you can directly onboard all your team members."
      utsSignUpPath={
        servesUtsBrowserSignIn()
          ? utsStartPath({ ...params, callbackPath: CALLBACK_PATH, signup: 'true' }, null, 'signup')
          : undefined
      }
      claudeSignInConfigured={Boolean(CLAUDE_SIGN_IN_CLIENT_ID)}
    />
  );
}
