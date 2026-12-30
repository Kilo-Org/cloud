import * as Sentry from '@sentry/nextjs';
import { Suspense } from 'react';
import { dehydrate, HydrationBoundary, isCancelledError, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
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
const PREFETCH_TIMEOUT_MS = 1500;

function reportPrefetchError(error: unknown) {
  if (isCancelledError(error)) return;
  if (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'AbortError'
  ) {
    return;
  }
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  Sentry.captureException(error);
}

async function DeferredOrganizationsPrefetch({
  queryClient,
  ready,
}: {
  queryClient: QueryClient;
  ready: Promise<void>;
}) {
  await ready;
  return <HydrationBoundary state={dehydrate(queryClient)} />;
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

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let timedOut = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

  const prefetch = (async () => {
    try {
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (timedOut) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      await queryClient
        .query(trpc.organizations.list.queryOptions(undefined, { trpc: { abortOnUnmount: true } }))
        .catch(reportPrefetchError);
    } catch (error) {
      reportPrefetchError(error);
    }
  })();

  const ready = (async () => {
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
      if (timedOut) {
        // Abort in-flight prefetches so they do not duplicate the client's refetches.
        await queryClient.cancelQueries();
      }
    } finally {
      clearTimeout(deadlineTimer);
    }
  })();

  return (
    <>
      <SlackGetStartedFlow />
      <Suspense fallback={null}>
        <DeferredOrganizationsPrefetch queryClient={queryClient} ready={ready} />
      </Suspense>
    </>
  );
}
