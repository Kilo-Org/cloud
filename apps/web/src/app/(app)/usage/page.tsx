import { Suspense } from 'react';
import { headers } from 'next/headers';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { UsageAnalyticsDashboard } from '@/components/usage-analytics/UsageAnalyticsDashboard';
import { ChatGptUsageLink } from '@/components/chatgpt/ChatGptUsageLink';
import { parseDashboardStateFromParams } from '@/components/usage-analytics/dashboard-state';
import { periodToDateRange } from '@/components/usage-analytics/date-range';
import { personalUsageQueryInputs } from '@/components/usage-analytics/usage-query-inputs';
import { resolveUsageView, usageViewTabs } from '@/components/usage-analytics/usage-view';
import {
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
} from '@/components/usage-analytics/dashboard-state';
import { rootRouter } from '@/routers/root-router';
import { withUsageReadScope } from '@/lib/usage-analytics/read-scope';

/** A slow backend must not hold the page; the client loads what the server did not. */
const USAGE_PAGE_PREFETCH_TIMEOUT_MS = 1500;

type UsagePageSearchParams = Record<string, string | string[] | undefined>;

function isExpectedPrefetchAbort(error: unknown): boolean {
  if (error instanceof TRPCError && error.code === 'TIMEOUT') return true;
  const candidate = error as { name?: unknown; message?: unknown } | null;
  if (typeof candidate !== 'object' || candidate === null) return false;
  return (
    candidate.name === 'CancelledError' ||
    candidate.name === 'AbortError' ||
    candidate.message === 'CancelledError'
  );
}

function reportPrefetchError(error: unknown) {
  // Auth refusals are expected for signed-out requests; the client handles its
  // own sign-in redirect.
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  if (isExpectedPrefetchAbort(error)) return;
  Sentry.captureException(error);
}

function toURLSearchParams(search: UsagePageSearchParams): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, item);
    } else if (value !== undefined) {
      params.set(key, value);
    }
  }
  return params;
}

/**
 * Query inputs for the personal usage overview the page renders first. Deep
 * links to an org-specific personal scope are clamped against the caller's
 * organizations list on the client, so those pages let the client fetch.
 * Other views (`compute`, `spend-alerts`) do not run the usage report queries.
 */
function resolvePrefetchInputs(search: UsagePageSearchParams) {
  const state = parseDashboardStateFromParams(toURLSearchParams(search));
  const tabs = usageViewTabs({
    hasEnterpriseUsageViews: false,
    isSalesDemo: false,
    canManageSpendAlerts: true,
  });
  if (resolveUsageView(state.usageView, tabs) !== 'overview') return null;
  if (
    state.personalView !== PERSONAL_VIEW_PERSONAL_ONLY &&
    state.personalView !== PERSONAL_VIEW_ALL_USAGE
  ) {
    return null;
  }
  return personalUsageQueryInputs({
    dateRange: periodToDateRange(state.period),
    granularity: state.granularity,
    costSource: state.costSource,
    filters: state.filters,
    chartMetric: state.chartMetric,
    groupBy: state.groupBy,
    personalScope:
      state.personalView === PERSONAL_VIEW_ALL_USAGE ? 'include-orgs' : 'personal-only',
  });
}

export default async function UsagePage({
  searchParams,
}: {
  searchParams?: Promise<UsagePageSearchParams>;
} = {}) {
  const user = await getUserFromAuthOrRedirect();
  const search = (await searchParams) ?? {};
  // Client-side navigations (such as the dashboard syncing filters through
  // `router.replace`) trigger RSC requests that re-render this page with the
  // new searchParams. The mounted dashboard hooks already fetch those keys, so
  // only prefetch on initial document loads to avoid doubling usage DB load.
  const candidateInputs = resolvePrefetchInputs(search);
  const inputs = candidateInputs && (await headers()).get('rsc') !== '1' ? candidateInputs : null;

  // Seed the overview queries so the settled zero-usage states paint on first
  // render instead of a full page of loading skeletons. A failed or slow
  // prefetch is non-fatal: the client queries still fetch and retry.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (inputs) {
    const deadlineAt = Date.now() + USAGE_PAGE_PREFETCH_TIMEOUT_MS;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const prefetch = withUsageReadScope(
        async () => {
          const ctx = await createTRPCContext();
          if (Date.now() >= deadlineAt) return;
          const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
          const results = await Promise.allSettled([
            queryClient.query(trpc.usageAnalytics.getSummary.queryOptions(inputs.summary)),
            queryClient.query(trpc.usageAnalytics.getTimeseries.queryOptions(inputs.timeseries)),
            queryClient.query(
              trpc.usageAnalytics.getBreakdown.queryOptions(inputs.featureBreakdown)
            ),
            queryClient.query(trpc.usageAnalytics.getBreakdown.queryOptions(inputs.modelBreakdown)),
            queryClient.query(
              trpc.usageAnalytics.getBreakdown.queryOptions(inputs.projectBreakdown)
            ),
            queryClient.query(trpc.usageAnalytics.getTable.queryOptions(inputs.table)),
          ]);
          for (const result of results) {
            if (
              result.status === 'rejected' &&
              !timedOut &&
              Date.now() < deadlineAt &&
              !isExpectedPrefetchAbort(result.reason)
            ) {
              reportPrefetchError(result.reason);
            }
          }
        },
        { deadlineAt }
      );
      // The prefetch may settle after the timeout below; keep its late
      // rejection from surfacing as an unhandled rejection.
      void prefetch.catch(() => undefined);
      await Promise.race([
        prefetch,
        new Promise<void>(resolve => {
          timeout = setTimeout(() => {
            timedOut = true;
            resolve();
          }, USAGE_PAGE_PREFETCH_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      if (!timedOut) reportPrefetchError(error);
    } finally {
      clearTimeout(timeout);
    }
    if (timedOut) {
      try {
        // Stop in-flight prefetches before dehydrating so the client refetch is
        // not raced by abandoned server work, while settled queries stay cached.
        await queryClient.cancelQueries();
      } catch (error) {
        if (!isExpectedPrefetchAbort(error)) reportPrefetchError(error);
      }
    }
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <Suspense>
        <UsageAnalyticsDashboard
          context="personal"
          title="Usage"
          notice={<ChatGptUsageLink kiloUserId={user.id} />}
        />
      </Suspense>
    </HydrationBoundary>
  );
}
