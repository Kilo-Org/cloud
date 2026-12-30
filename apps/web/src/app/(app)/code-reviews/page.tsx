import { headers } from 'next/headers';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import {
  IS_IN_AUTOMATED_TEST,
  isLocalCodeReviewDevelopmentEnabled,
} from '@kilocode/web-shared/lib/config.server';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import { smartAppBannerItunes } from '@/lib/smart-app-banner';
import { rootRouter } from '@/routers/root-router';
import { ReviewAgentPageClient } from './ReviewAgentPageClient';

/** A slow backend must not hold the page; the client loads what the server did not. */
const REVIEW_PAGE_PREFETCH_TIMEOUT_MS = 1500;

export const metadata = { itunes: smartAppBannerItunes('/code-reviews') };

type ReviewAgentPageProps = {
  searchParams: Promise<{ success?: string; error?: string; platform?: string }>;
};

export default async function PersonalReviewAgentPage({ searchParams }: ReviewAgentPageProps) {
  const [search, { auth, user }] = await Promise.all([
    searchParams,
    getServerComponentUserOrRedirect('/users/sign_in?callbackPath=/code-reviews'),
  ]);
  const platform = search.platform === 'gitlab' ? 'gitlab' : 'github';
  // Automated browser sessions (for example UX proof captures) enable fake login through
  // DEBUG_SHOW_DEV_UI. Keep the real disconnected onboarding visible there instead of
  // treating the fake-login flag as a local Code Reviewer bypass.
  const localCodeReviewDevelopmentEnabled =
    isLocalCodeReviewDevelopmentEnabled() && !IS_IN_AUTOMATED_TEST;

  // Seed the connection status and configuration queries so the setup state and
  // configuration form render on the first paint instead of after a client round
  // trip. Use the full request context so credential-scoped procedure guards (such
  // as the signed-organization check) run during prefetch as they do for tRPC
  // requests. A failed or slow prefetch is non-fatal: the client queries still
  // fetch and retry, and the repository list loads client-side.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // Client-side navigations (such as an RSC refresh) re-render the page while
  // the mounted client already holds these queries, so only prefetch on
  // initial document loads.
  const isRscRequest = (await headers()).get('rsc') === '1';
  if (!isRscRequest) {
    await runBoundedServerPrefetch({
      queryClient,
      timeoutMs: REVIEW_PAGE_PREFETCH_TIMEOUT_MS,
      reportErrorsAfterTimeout: true,
      prefetch: async ({ isTimedOut, deadlineAt }) => {
        const ctx = await createTRPCContext({ resolvedAuth: auth });
        if (isTimedOut() || Date.now() >= deadlineAt) return;
        const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
        const queryOptions = { trpc: { abortOnUnmount: true } };
        const results = await Promise.allSettled([
          platform === 'gitlab'
            ? queryClient.query(
                trpc.personalReviewAgent.getGitLabStatus.queryOptions(undefined, queryOptions)
              )
            : queryClient.query(
                trpc.personalReviewAgent.getGitHubStatus.queryOptions(undefined, queryOptions)
              ),
          queryClient.query(
            trpc.personalReviewAgent.getReviewConfig.queryOptions({ platform }, queryOptions)
          ),
          queryClient.query(
            trpc.models.selectorList.queryOptions(
              {
                organizationId: undefined,
                audience: 'shared_services',
              },
              queryOptions
            )
          ),
        ]);
        for (const result of results) {
          if (result.status === 'rejected') {
            reportServerPrefetchError(result.reason);
          }
        }
      },
    });
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <ReviewAgentPageClient
        userId={user.id}
        userName={user.google_user_name}
        successMessage={search.success}
        errorMessage={search.error}
        localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
      />
    </HydrationBoundary>
  );
}
