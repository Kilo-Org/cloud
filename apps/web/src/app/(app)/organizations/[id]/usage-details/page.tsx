import { Suspense } from 'react';
import { headers } from 'next/headers';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { UsageAnalyticsDashboard } from '@/components/usage-analytics/UsageAnalyticsDashboard';
import { periodToDateRange } from '@/components/usage-analytics/date-range';
import { resolveUsageView, usageViewTabs } from '@/components/usage-analytics/usage-view';
import {
  VALID_PERIODS,
  VALID_USAGE_VIEWS,
  type PeriodOption,
  type UsageView,
} from '@/components/usage-analytics/types';
import { roundAIAdoptionDateRange } from '@/lib/organizations/ai-adoption-date-range';
import { rootRouter } from '@/routers/root-router';

/** A slow backend must not hold the page; the client loads what the server did not. */
const USAGE_DETAILS_PREFETCH_TIMEOUT_MS = 1500;

type UsageDetailsSearchParams = Record<string, string | string[] | undefined>;

function firstSearchParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The period the dashboard uses for this URL: validated against the same list
 * as `useUsageDashboardState`, with the same sales-demo/support defaults.
 * Returns null unless the server renders an AI Adoption card for the page
 * organization: not a sales demo, the resolved view is overview or ai-usage,
 * and the scope is absent, self, the page organization, or a support grant.
 */
function resolveAIAdoptionPrefetchPeriod({
  organization,
  role,
  isSupport,
  isSalesDemo,
  searchParams,
}: {
  organization: Pick<Organization, 'id' | 'plan'>;
  role: OrganizationRole;
  isSupport: boolean;
  isSalesDemo: boolean;
  searchParams: UsageDetailsSearchParams;
}): PeriodOption | null {
  if (isSalesDemo) return null;

  const rawScope = firstSearchParam(searchParams.scope);
  if (!isSupport && rawScope !== undefined && rawScope !== 'self' && rawScope !== organization.id) {
    return null;
  }

  // Mirrors the dashboard's `orgWideDefaults` for support grants (sales demos
  // are excluded above).
  const supportDefaults = isSupport
    ? { period: '30d' as const, usageView: 'ai-usage' as const }
    : undefined;
  const rawView = firstSearchParam(searchParams.view);
  const requestedView = VALID_USAGE_VIEWS.includes(rawView as UsageView)
    ? (rawView as UsageView)
    : (supportDefaults?.usageView ?? 'overview');
  const tabs = usageViewTabs({
    hasEnterpriseUsageViews: organization.plan === 'enterprise',
    isSalesDemo,
    canManageSpendAlerts: canManageOrganizationBilling(role),
    isSupport,
  });
  const activeView = resolveUsageView(requestedView, tabs);
  if (activeView !== 'ai-usage' && activeView !== 'overview') return null;

  const rawPeriod = firstSearchParam(searchParams.period);
  return VALID_PERIODS.includes(rawPeriod as PeriodOption)
    ? (rawPeriod as PeriodOption)
    : (supportDefaults?.period ?? '7d');
}

async function UsageDetailsPageContent({
  organization,
  role,
  isSupport,
  searchParams,
}: {
  organization: Organization;
  role: OrganizationRole;
  isSupport: boolean;
  searchParams: UsageDetailsSearchParams;
}) {
  const isSalesDemo = organization.settings.is_sales_demo === true;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const prefetchPeriod = resolveAIAdoptionPrefetchPeriod({
    organization,
    role,
    isSupport,
    isSalesDemo,
    searchParams,
  });
  // Client-side navigations (such as the dashboard syncing filters through
  // `router.replace`) trigger RSC requests that re-render this page with the
  // new searchParams. The mounted dashboard hooks already fetch those keys, so
  // only prefetch on initial document loads to avoid doubling usage DB load.
  const isRscNavigation = prefetchPeriod ? (await headers()).get('rsc') === '1' : false;

  if (prefetchPeriod && !isRscNavigation) {
    const deadlineAt = Date.now() + USAGE_DETAILS_PREFETCH_TIMEOUT_MS;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const prefetch = (async () => {
        try {
          const ctx = await createTRPCContext();
          if (Date.now() >= deadlineAt) return;
          const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
          const range = roundAIAdoptionDateRange(periodToDateRange(prefetchPeriod));
          await queryClient.query(
            trpc.organizations.usageDetails.getAIAdoptionTimeseries.queryOptions({
              organizationId: organization.id,
              startDate: range.startDate,
              endDate: range.endDate,
            })
          );
        } catch (error) {
          Sentry.captureException(error);
        }
      })();
      await Promise.race([
        prefetch,
        new Promise<void>(resolve => {
          timeout = setTimeout(resolve, USAGE_DETAILS_PREFETCH_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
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
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<UsageDetailsSearchParams>;
}) {
  const search = (await searchParams) ?? {};
  return (
    <OrganizationByPageLayout
      params={params}
      supportRead="/organizations/[id]/usage-details"
      fullBleed
      render={({ organization, role, isSupport }) => (
        <Suspense>
          <UsageDetailsPageContent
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
