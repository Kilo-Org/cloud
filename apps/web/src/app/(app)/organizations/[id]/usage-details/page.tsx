import { Suspense } from 'react';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import { withUsageReadScope } from '@/lib/usage-analytics/read-scope';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { UsageAnalyticsDashboard } from '@/components/usage-analytics/UsageAnalyticsDashboard';
import { isSalesDemoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';
import {
  ORG_SCOPE_ALL_ORGS,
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

type UsageDetailsSearchParams = Record<string, string | string[] | undefined>;

function reportUsageDetailsPrefetchError(error: unknown) {
  // Malformed or stale URL scopes and filters produce expected refusals;
  // those are user input errors, not server failures.
  if (error instanceof TRPCError && (error.code === 'BAD_REQUEST' || error.code === 'NOT_FOUND')) {
    return;
  }
  reportServerPrefetchError(error);
}

function toURLSearchParams(search: UsageDetailsSearchParams | undefined): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search ?? {})) {
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, item);
    } else if (value !== undefined) {
      params.set(key, value);
    }
  }
  return params;
}

async function OrganizationUsageStatsPageContent({
  organization,
  role,
  isSupport,
  searchParams,
}: {
  organization: Pick<Organization, 'id' | 'name' | 'plan' | 'settings'>;
  role: OrganizationRole;
  isSupport: boolean;
  searchParams: UsageDetailsSearchParams | undefined;
}) {
  const search = toURLSearchParams(searchParams);
  const isSalesDemo = isSalesDemoOrganizationSettings(organization.settings);
  const isOrgAdmin = !isSupport && (role === 'owner' || role === 'billing_manager');
  // Mirror UsageAnalyticsDashboard's initial state resolution, including the
  // defaults and legacy `?viewAs=org-wide` migration, so the prefetched keys
  // match the queries the client hooks read on first render.
  const orgWideDefaults: Partial<DashboardState> | undefined =
    isSalesDemo || isSupport
      ? {
          usageView: 'ai-usage',
          period: '30d',
          granularity: 'day',
          orgScope: organization.id,
        }
      : undefined;
  const legacyOrgWideScope =
    search.get('scope') == null && search.get('viewAs') === 'org-wide'
      ? organization.id
      : undefined;
  const adminDefaults: Partial<DashboardState> | undefined =
    isOrgAdmin && !legacyOrgWideScope ? { orgScope: organization.id } : undefined;
  const state = parseDashboardStateFromParams(
    search,
    orgWideDefaults ?? (legacyOrgWideScope ? { orgScope: legacyOrgWideScope } : adminDefaults)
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
  const isAllOrgsScope = isOrgAdmin && resolvedOrgScope === ORG_SCOPE_ALL_ORGS;
  const isSelfOrgScope = resolvedOrgScope === ORG_SCOPE_SELF;
  const effectiveOrgId = isAllOrgsScope
    ? null
    : isSelfOrgScope
      ? organization.id
      : resolvedOrgScope;
  const isOrgWideView = (isOrgAdmin || isSupport) && !isSelfOrgScope;

  // Seed the initial usage analytics queries so the page paints settled data
  // instead of loading skeletons. A failed or slow prefetch is non-fatal: the
  // client queries still fetch and retry.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  await runBoundedServerPrefetch({
    queryClient,
    timeoutMs: USAGE_DETAILS_PREFETCH_TIMEOUT_MS,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      // getServerComponentAuth is request-cached, so this reuses the identity
      // already resolved by the layout instead of authenticating again.
      const auth = await getServerComponentAuth();
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      await withUsageReadScope(
        async () => {
          const ctx = await createTRPCContext({ resolvedAuth: auth });
          if (isTimedOut() || Date.now() >= deadlineAt) return;
          const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
          const requestOptions = { trpc: { abortOnUnmount: true } };
          const queries: Array<() => Promise<unknown>> = [];
          if (!isAllOrgsScope && effectiveOrgId !== null) {
            queries.push(() =>
              queryClient.query(
                trpc.usageAnalytics.getCoverage.queryOptions(
                  { organizationId: effectiveOrgId },
                  requestOptions
                )
              )
            );
          }
          if (isOrgAdmin) {
            queries.push(() =>
              queryClient.query(
                trpc.usageAnalytics.getScopeOrganizations.queryOptions(
                  { organizationId: organization.id },
                  requestOptions
                )
              )
            );
          }
          if (showDetailedUsage && !isAllOrgsScope) {
            const common = commonFilters({
              organizationId: effectiveOrgId,
              organizationIds: null,
              dateRange: periodToDateRange(state.period),
              granularity: state.granularity,
              costSource: state.costSource,
              filters: state.filters,
              personalScope: 'include-orgs',
              viewAs: isOrgWideView ? 'org-wide' : 'self',
              accountFilter: isOrgWideView ? state.accountFilter : 'all',
              allowPartialHistory: true,
            });
            queries.push(
              () =>
                queryClient.query(
                  trpc.usageAnalytics.getDashboard.queryOptions(
                    {
                      ...common,
                      includeUserBreakdown: isOrgWideView,
                      featureLimit: USAGE_BREAKDOWN_LIMITS.feature,
                      modelLimit: USAGE_BREAKDOWN_LIMITS.model,
                      projectLimit: USAGE_BREAKDOWN_LIMITS.project,
                      userLimit: USAGE_BREAKDOWN_LIMITS.user,
                    },
                    requestOptions
                  )
                ),
              () =>
                queryClient.query(
                  trpc.usageAnalytics.getTimeseries.queryOptions(
                    {
                      ...common,
                      metric: state.chartMetric,
                      splitBy: state.groupBy === 'none' ? undefined : state.groupBy,
                    },
                    requestOptions
                  )
                ),
              () =>
                queryClient.query(
                  trpc.usageAnalytics.getTable.queryOptions(
                    {
                      ...common,
                      groupBy: state.groupBy === 'none' ? [] : [state.groupBy],
                      limit: USAGE_BREAKDOWN_LIMITS.table,
                    },
                    requestOptions
                  )
                )
            );
          }
          const results = await Promise.allSettled(queries.map(run => run()));
          for (const result of results) {
            if (result.status === 'rejected' && !isTimedOut() && Date.now() < deadlineAt) {
              reportUsageDetailsPrefetchError(result.reason);
            }
          }
        },
        { deadlineAt }
      );
    },
  });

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
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<UsageDetailsSearchParams>;
}) {
  const search = await searchParams;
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
            searchParams={search}
          />
        </Suspense>
      )}
    />
  );
}
