import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { isLocalCodeReviewDevelopmentEnabled } from '@kilocode/web-shared/lib/config.server';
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
  const search = await searchParams;
  const user = await getUserFromAuthOrRedirect('/users/sign_in?callbackPath=/code-reviews');
  const platform = search.platform === 'gitlab' ? 'gitlab' : 'github';
  const localCodeReviewDevelopmentEnabled = isLocalCodeReviewDevelopmentEnabled();

  // Seed the connection status and configuration queries from the user this page
  // already authenticated so the setup state and configuration form render on the
  // first paint instead of after a client round trip. A failed or slow prefetch is
  // non-fatal: the client queries still fetch and retry.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const prefetch = (async () => {
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx: { user }, queryClient });
      const results = await Promise.allSettled([
        queryClient.query(trpc.personalReviewAgent.getGitHubStatus.queryOptions()),
        queryClient.query(trpc.personalReviewAgent.getGitLabStatus.queryOptions()),
        queryClient.query(trpc.personalReviewAgent.getReviewConfig.queryOptions({ platform })),
        queryClient.query(
          platform === 'gitlab'
            ? trpc.personalReviewAgent.listGitLabRepositories.queryOptions({ forceRefresh: false })
            : trpc.personalReviewAgent.listGitHubRepositories.queryOptions({ forceRefresh: false })
        ),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') Sentry.captureException(result.reason);
      }
    })();
    await Promise.race([
      prefetch,
      new Promise(resolve => {
        timeout = setTimeout(resolve, REVIEW_PAGE_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    Sentry.captureException(error);
  } finally {
    clearTimeout(timeout);
  }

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
