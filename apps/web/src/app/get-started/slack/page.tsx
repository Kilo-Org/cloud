import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { throwIfSessionCheckUnavailable } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { redirect } from 'next/navigation';
import { resolveAuthPageSearchParams } from '@/lib/auth/auth-page-wrapper';
import { utsStartPath } from '@/lib/auth/uts-start-path';
import { GetStartedPage } from '@/components/auth/GetStartedPage';
import { SlackGetStartedFlow } from './_components/SlackGetStartedFlow';

const CALLBACK_PATH = '/get-started/slack';
const TITLE = 'Get Started with Kilo for Slack';
const SIGN_UP_TEXT =
  'Sign up to connect Kilo to your Slack workspace and start chatting with AI directly from Slack.';

export default async function GetStartedSlackPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string>>;
}) {
  const auth = await getUserFromAuth({ adminOnly: false, DANGEROUS_allowBlockedUsers: true });
  throwIfSessionCheckUnavailable(auth);
  const { user } = auth;

  if (!user) {
    const { params, error } = await resolveAuthPageSearchParams(searchParams);
    return (
      <GetStartedPage
        title={TITLE}
        callbackPath={CALLBACK_PATH}
        searchParams={params}
        error={error}
        signUpText={SIGN_UP_TEXT}
        utsSignUpPath={utsStartPath(
          { ...params, callbackPath: CALLBACK_PATH, signup: 'true' },
          null,
          'signup'
        )}
      />
    );
  }

  if (isBlockedAccount(user)) {
    redirect('/account-blocked');
  }

  if (user.has_validation_stytch === null) {
    redirect(`/account-verification?callbackPath=${CALLBACK_PATH}`);
  }

  return <SlackGetStartedFlow />;
}
