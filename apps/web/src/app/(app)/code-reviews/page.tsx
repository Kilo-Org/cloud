import { headers } from 'next/headers';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import {
  IS_IN_AUTOMATED_TEST,
  isLocalCodeReviewDevelopmentEnabled,
} from '@kilocode/web-shared/lib/config.server';
import { smartAppBannerItunes } from '@/lib/smart-app-banner';
import { rootRouter } from '@/routers/root-router';
import { reportServerPrefetchError } from '@/lib/trpc/server-prefetch';
import { runReviewPagePrefetch } from './prefetch';
import { ReviewAgentPageClient } from './ReviewAgentPageClient';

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
  // Client-side navigations re-render the page while the mounted client already
  // owns these queries, so only prefetch on initial document loads. Auth has
  // already resolved above, so redirects still run for RSC requests.
  const isRscRequest = (await headers()).get('rsc') === '1';
  await runReviewPagePrefetch({
    isRscRequest,
    queryClient,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const results = await Promise.allSettled([
        queryClient.query(trpc.personalReviewAgent.getGitHubStatus.queryOptions()),
        queryClient.query(trpc.personalReviewAgent.getGitLabStatus.queryOptions()),
        queryClient.query(trpc.personalReviewAgent.getReviewConfig.queryOptions({ platform })),
        queryClient.query(
          trpc.models.selectorList.queryOptions({
            organizationId: undefined,
            audience: 'shared_services',
          })
        ),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') reportServerPrefetchError(result.reason);
      }
    },
  });

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <ReviewAgentPageClient
        userId={user.id}
        userName={user.google_user_name}
        successMessage={search.success}
        errorMessage={search.error}
        initialPlatform={platform}
        localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
      />
    </HydrationBoundary>
  );
}
