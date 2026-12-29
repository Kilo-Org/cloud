import { Suspense } from 'react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { UsageAnalyticsDashboard } from '@/components/usage-analytics/UsageAnalyticsDashboard';
import { isSalesDemoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';
import {
  ORG_SCOPE_SELF,
  parseDashboardStateFromParams,
  type DashboardState,
} from '@/components/usage-analytics/dashboard-state';
import { periodToDateRange } from '@/components/usage-analytics/date-range';
import {
  USAGE_BREAKDOWN_LIMITS,
  commonFilters,
} from '@/components/usage-analytics/usage-query-inputs';
import { resolveUsageView, usageViewTabs } from '@/components/usage-analytics/usage-view';

/** A slow backend must not hold the page; the client loads what the server did not. */
const USAGE_DETAILS_PREFETCH_TIMEOUT_MS = 1500;

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'CancelledError';
}

function reportPrefetchError(error: unknown) {
  // Auth refusals are expected for signed-out requests; the client handles its
  // own sign-in redirect.
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  if (isAbortError(error)) return;
  Sentry.captureException(error);
}

async function OrganizationUsageStatsPageContent({
  organization,
  role,
  isSupport,
}: {
  organization: Pick<Organization, 'id' | 'name' | 'plan' | 'settings'>;
  role: OrganizationRole;
  isSupport: boolean;
}) {
  const isSalesDemo = isSalesDemoOrganizationSettings(organization.settings);
  const isOrgAdmin = !isSupport && (role === 'owner' || role === 'billing_manager');
  // Mirror UsageAnalyticsDashboard's initial default state so the prefetched
  // keys match the queries the client hooks read on first render.
  const orgWideDefaults: Partial<DashboardState> | undefined =
    isSalesDemo || isSupport
      ? {
          usageView: 'ai-usage',
          period: '30d',
          granularity: 'day',
          orgScope: organization.id,
        }
      : undefined;
  const adminDefaults: Partial<DashboardState> | undefined = isOrgAdmin
    ? { orgScope: organization.id }
    : undefined;
  const state = parseDashboardStateFromParams(
    new URLSearchParams(),
    orgWideDefaults ?? adminDefaults
  );
  const hasEnterpriseUsageViews = organization.plan === 'enterprise';
  const tabs = usageViewTabs({
    hasEnterpriseUsageViews,
    isSalesDemo,
    canManageSpendAlerts: canManageOrganizationBilling(role),
    isSupport,
  });
  const activeView = resolveUsageView(state.usageView, tabs);
  const showDetailedUsage = activeView === (hasEnterpriseUsageViews ? 'ai-usage' : 'overview');
  const resolvedOrgScope = isSupport
    ? organization.id
    : isOrgAdmin
      ? state.orgScope
      : ORG_SCOPE_SELF;
  const isOrgWideView = (isOrgAdmin || isSupport) && resolvedOrgScope !== ORG_SCOPE_SELF;

  // Seed the default usage analytics queries so the page paints settled data
  // instead of loading skeletons. A failed or slow prefetch is non-fatal: the
  // client queries still fetch and retry.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const deadlineAt = Date.now() + USAGE_DETAILS_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext();
      if (Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const queries: Array<() => Promise<unknown>> = [
        () =>
          queryClient.query(
            trpc.usageAnalytics.getCoverage.queryOptions({ organizationId: organization.id })
          ),
      ];
      if (isOrgAdmin) {
        queries.push(() =>
          queryClient.query(
            trpc.usageAnalytics.getScopeOrganizations.queryOptions({
              organizationId: organization.id,
            })
          )
        );
      }
      if (showDetailedUsage) {
        const common = commonFilters({
          organizationId: organization.id,
          organizationIds: null,
          dateRange: periodToDateRange(state.period),
          granularity: state.granularity,
          costSource: state.costSource,
          filters: state.filters,
          personalScope: 'include-orgs',
          viewAs: isOrgWideView ? 'org-wide' : 'self',
          accountFilter: 'all',
          allowPartialHistory: true,
        });
        queries.push(
          () =>
            queryClient.query(
              trpc.usageAnalytics.getDashboard.queryOptions({
                ...common,
                includeUserBreakdown: isOrgWideView,
                featureLimit: USAGE_BREAKDOWN_LIMITS.feature,
                modelLimit: USAGE_BREAKDOWN_LIMITS.model,
                projectLimit: USAGE_BREAKDOWN_LIMITS.project,
                userLimit: USAGE_BREAKDOWN_LIMITS.user,
              })
            ),
          () =>
            queryClient.query(
              trpc.usageAnalytics.getTimeseries.queryOptions({
                ...common,
                metric: state.chartMetric,
                splitBy: state.groupBy === 'none' ? undefined : state.groupBy,
              })
            ),
          () =>
            queryClient.query(
              trpc.usageAnalytics.getTable.queryOptions({
                ...common,
                groupBy: state.groupBy === 'none' ? [] : [state.groupBy],
                limit: USAGE_BREAKDOWN_LIMITS.table,
              })
            )
        );
      }
      const results = await Promise.allSettled(queries.map(run => run()));
      for (const result of results) {
        if (result.status === 'rejected') reportPrefetchError(result.reason);
      }
    })();
    // Once the race settles on timeout, keep a late rejection from surfacing as
    // an unhandled rejection.
    void prefetch.catch(() => undefined);
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          resolve();
        }, USAGE_DETAILS_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    if (!timedOut) reportPrefetchError(error);
  } finally {
    clearTimeout(timeout);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <UsageAnalyticsDashboard
        context="organization"
        organizationId={organization.id}
        organizationName={organization.name}
        callerRole={role}
        isSupport={isSupport}
        organizationPlan={organization.plan}
        isSalesDemo={isSalesDemo}
        title={`Usage — ${organization.name}`}
      />
    </HydrationBoundary>
  );
}

export default async function OrganizationUsageStatsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      supportRead="/organizations/[id]/usage-details"
      fullBleed
      render={({ organization, role, isSupport }) => (
        <Suspense fallback={null}>
          <OrganizationUsageStatsPageContent
            organization={organization}
            role={role}
            isSupport={isSupport}
          />
        </Suspense>
      )}
    />
  );
}
