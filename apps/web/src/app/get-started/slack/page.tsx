import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { throwIfSessionCheckUnavailable } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import { CLAUDE_SIGN_IN_CLIENT_ID } from '@kilocode/web-shared/lib/auth/claude/config';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { redirect } from 'next/navigation';
import { getAuthPageProps, resolveAuthPageSearchParams } from '@/lib/auth/auth-page-wrapper';
import { utsStartPath } from '@/lib/auth/uts-start-path';
import { GetStartedPage } from '@/components/auth/GetStartedPage';
import { SlackGetStartedFlow } from './_components/SlackGetStartedFlow';

const CALLBACK_PATH = '/get-started/slack';
const TITLE = 'Get Started with Kilo for Slack';
const SIGN_UP_TEXT =
  'Sign up to connect Kilo to your Slack workspace and start chatting with AI directly from Slack.';
const PREFETCH_TIMEOUT_MS = 1500;

function reportPrefetchError(error: unknown) {
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  Sentry.captureException(error);
}

export default async function GetStartedSlackPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string>>;
}) {
  const auth = await getUserFromAuth({ adminOnly: false, DANGEROUS_allowBlockedUsers: true });
  throwIfSessionCheckUnavailable(auth);
  const { user } = auth;

  if (!user) {
    // The UTS entry reuses the auth read above: a signed-out visitor needs only the sign-up link,
    // whose start path validates the callback and keeps the attribution parameters.
    if (servesUtsBrowserSignIn()) {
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
    const { params, error } = await getAuthPageProps(searchParams);
    return (
      <GetStartedPage
        title={TITLE}
        callbackPath={CALLBACK_PATH}
        searchParams={params}
        error={error}
        signUpText={SIGN_UP_TEXT}
        claudeSignInConfigured={Boolean(CLAUDE_SIGN_IN_CLIENT_ID)}
      />
    );
  }

  if (isBlockedAccount(user)) {
    redirect('/account-blocked');
  }

  if (user.has_validation_stytch === null) {
    redirect(`/account-verification?callbackPath=${CALLBACK_PATH}`);
  }

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let timedOut = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

  const prefetch = (async () => {
    try {
      const ctx = await createTRPCContext();
      if (timedOut) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      await queryClient.query(trpc.organizations.list.queryOptions()).catch(reportPrefetchError);
    } catch (error) {
      reportPrefetchError(error);
    }
  })();

  try {
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        deadlineTimer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(deadlineTimer);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <SlackGetStartedFlow />
    </HydrationBoundary>
  );
}
