import { Suspense } from 'react';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import { isLocalCodeReviewDevelopmentEnabled } from '@kilocode/web-shared/lib/config.server';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import { rootRouter } from '@/routers/root-router';
import { ReviewAgentPageClient } from './ReviewAgentPageClient';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';

const GITHUB_TABS = ['config', 'jobs', 'memory', 'analytics'] as const;
const GITLAB_TABS = ['config', 'jobs', 'analytics'] as const;
const BITBUCKET_TABS = ['config'] as const;

type ReviewAgentTab = (typeof GITHUB_TABS)[number];
type Platform = 'github' | 'gitlab' | 'bitbucket';

type ReviewAgentPageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    success?: string;
    error?: string;
    platform?: string;
    tab?: string;
    returnTo?: string;
    view?: string;
  }>;
};

function parseInitialTab(platform: Platform, tab: string | undefined): ReviewAgentTab {
  const validTabs: readonly string[] =
    platform === 'gitlab' ? GITLAB_TABS : platform === 'bitbucket' ? BITBUCKET_TABS : GITHUB_TABS;
  return tab && validTabs.includes(tab) ? (tab as ReviewAgentTab) : 'config';
}

async function ReviewAgentPageContent({
  organizationId,
  organizationName,
  canManageGitLab,
  successMessage,
  errorMessage,
  initialPlatform,
  initialTab,
  localCodeReviewDevelopmentEnabled,
  returnTo,
  initialBitbucketView,
}: {
  organizationId: string;
  organizationName: string;
  canManageGitLab: boolean;
  successMessage?: string;
  errorMessage?: string;
  initialPlatform: Platform;
  initialTab: ReviewAgentTab;
  localCodeReviewDevelopmentEnabled: boolean;
  returnTo?: string;
  initialBitbucketView: 'config' | 'jobs';
}) {
  // Seed the connection status, Bitbucket readiness, and selected configuration
  // queries so the tabs and config form render accurately on first paint. Use the
  // full request context so procedure authorization runs during prefetch as it
  // does for tRPC requests. A failed or slow prefetch is non-fatal: the client
  // queries still fetch and retry, and repositories and entitlement load lazily.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  await runBoundedServerPrefetch({
    queryClient,
    reportErrorsAfterTimeout: true,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      // getServerComponentAuth is request-cached, so this reuses the identity
      // already resolved by the layout instead of authenticating again.
      const auth = await getServerComponentAuth();
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const scopedInput = { organizationId };
      const queryOptions = { trpc: { abortOnUnmount: true } };
      const prefetchSelectedStatus = () => {
        if (initialPlatform === 'github') {
          return queryClient.query(
            trpc.organizations.reviewAgent.getGitHubStatus.queryOptions(scopedInput, queryOptions)
          );
        }
        if (initialPlatform === 'gitlab') {
          return queryClient.query(
            trpc.organizations.reviewAgent.getGitLabStatus.queryOptions(scopedInput, queryOptions)
          );
        }
        return queryClient.query(
          trpc.organizations.reviewAgent.getBitbucketReadiness.queryOptions(
            scopedInput,
            queryOptions
          )
        );
      };
      const results = await Promise.allSettled([
        prefetchSelectedStatus(),
        queryClient.query(
          trpc.organizations.reviewAgent.getReviewConfig.queryOptions(
            {
              organizationId,
              platform: initialPlatform,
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
  const state = dehydrate(queryClient);
  // The request-local client only existed to seed the prefetched queries.
  queryClient.clear();

  return (
    <HydrationBoundary state={state}>
      <ReviewAgentPageClient
        organizationId={organizationId}
        canManageGitLab={canManageGitLab}
        organizationName={organizationName}
        successMessage={successMessage}
        errorMessage={errorMessage}
        initialPlatform={initialPlatform}
        initialTab={initialTab}
        localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
        returnTo={returnTo}
        initialBitbucketView={initialBitbucketView}
      />
    </HydrationBoundary>
  );
}

export default async function ReviewAgentPage({ params, searchParams }: ReviewAgentPageProps) {
  const search = await searchParams;
  const localCodeReviewDevelopmentEnabled = isLocalCodeReviewDevelopmentEnabled();
  const returnTo = search.returnTo ? validateReturnPath(search.returnTo) : null;
  const platform: Platform =
    search.platform === 'gitlab' || search.platform === 'bitbucket' ? search.platform : 'github';
  const bitbucketView = search.view === 'jobs' ? 'jobs' : 'config';
  const initialTab = parseInitialTab(platform, search.tab);

  return (
    <OrganizationByPageLayout
      params={params}
      render={({ organization, role }) => (
        <Suspense>
          <ReviewAgentPageContent
            organizationId={organization.id}
            canManageGitLab={canManageOrganizationBilling(role)}
            organizationName={organization.name}
            successMessage={search.success}
            errorMessage={search.error}
            initialPlatform={platform}
            initialTab={initialTab}
            localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
            returnTo={returnTo ?? undefined}
            initialBitbucketView={bitbucketView}
          />
        </Suspense>
      )}
    />
  );
}
