import { notFound } from 'next/navigation';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import { withUsageReadScope } from '@/lib/usage-analytics/read-scope';
import { periodToDateRange } from '@/components/usage-analytics/date-range';
import { defaultGranularityForPeriod } from '@/components/usage-analytics/dashboard-state';
import { withUsageViewerQueryOptions } from '@/components/usage-analytics/usage-query-inputs';
import {
  parseSubOrganizationPeopleSearchParams,
  SubOrganizationPeopleInputSchema,
} from '@/lib/organizations/sub-organizations/people-filters';
import { SubOrganizationsPage } from '../SubOrganizationsPage';
import { isSubOrganizationSection } from '../sections';

/** A slow backend must not hold the page; the client loads what the server did not. */
const SUB_ORGANIZATIONS_PREFETCH_TIMEOUT_MS = 1500;
const DEFAULT_USAGE_PERIOD = '30d' as const;

type PageSearchParams = Record<string, string | string[] | undefined>;

function reportSubOrganizationsPrefetchError(error: unknown) {
  // URL-driven people filters can produce expected refusals (an overlong
  // search or a stale child id); those are not server failures.
  if (error instanceof TRPCError && (error.code === 'BAD_REQUEST' || error.code === 'NOT_FOUND')) {
    return;
  }
  reportServerPrefetchError(error);
}

function toURLSearchParams(search: PageSearchParams | undefined): URLSearchParams {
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

export default async function OrganizationSubOrganizationSectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; section: string }>;
  searchParams?: Promise<PageSearchParams>;
}) {
  const { id, section } = await params;
  if (!isSubOrganizationSection(section)) notFound();
  const search = await searchParams;

  // Seed only the active section's initial queries so the tab paints its data
  // on first render instead of flashing loading. A failed or slow prefetch is
  // non-fatal: the client queries still fetch and retry.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  if (section !== 'distribute-funds') {
    await runBoundedServerPrefetch({
      queryClient,
      timeoutMs: SUB_ORGANIZATIONS_PREFETCH_TIMEOUT_MS,
      reportError: reportSubOrganizationsPrefetchError,
      prefetch: async ({ isTimedOut, deadlineAt }) => {
        // getServerComponentAuth is request-cached, so this reuses the identity
        // already resolved by the layout instead of authenticating again.
        const auth = await getServerComponentAuth();
        const viewerId = auth.user?.id;
        if (!viewerId || isTimedOut() || Date.now() >= deadlineAt) return;
        await withUsageReadScope(
          async () => {
            const ctx = await createTRPCContext({ resolvedAuth: auth });
            if (isTimedOut() || Date.now() >= deadlineAt) return;
            const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
            const dateRange = periodToDateRange(DEFAULT_USAGE_PERIOD);
            const granularity = defaultGranularityForPeriod(DEFAULT_USAGE_PERIOD);
            const queryOptions = { trpc: { abortOnUnmount: true } };
            const thirtyDayUsage = () => {
              const options = trpc.organizations.subOrganizations.usage.queryOptions(
                {
                  organizationId: id,
                  startDate: dateRange.startDate,
                  endDate: dateRange.endDate,
                  granularity,
                },
                queryOptions
              );
              return withUsageViewerQueryOptions(options, viewerId);
            };

            const queries: Array<() => Promise<unknown>> = (() => {
              switch (section) {
                case 'overview':
                  return [
                    () =>
                      queryClient.query(
                        trpc.organizations.subOrganizations.overview.queryOptions(
                          { organizationId: id },
                          queryOptions
                        )
                      ),
                    () => queryClient.query(thirtyDayUsage()),
                  ];
                case 'credits':
                  return [
                    () =>
                      queryClient.query(
                        trpc.organizations.subOrganizations.credits.queryOptions(
                          { organizationId: id },
                          queryOptions
                        )
                      ),
                    () => queryClient.query(thirtyDayUsage()),
                  ];
                case 'usage':
                  return [() => queryClient.query(thirtyDayUsage())];
                case 'people': {
                  const filters = parseSubOrganizationPeopleSearchParams(toURLSearchParams(search));
                  if (!SubOrganizationPeopleInputSchema.safeParse(filters).success) return [];
                  return [
                    () =>
                      queryClient.query(
                        trpc.organizations.subOrganizations.people.queryOptions(
                          { organizationId: id, ...filters },
                          queryOptions
                        )
                      ),
                  ];
                }
                case 'models':
                  return [
                    () =>
                      queryClient.query(
                        trpc.organizations.subOrganizations.modelPolicy.queryOptions(
                          { organizationId: id },
                          queryOptions
                        )
                      ),
                  ];
                case 'permissions':
                  return [
                    () =>
                      queryClient.query(
                        trpc.organizations.subOrganizations.permissions.queryOptions(
                          { organizationId: id },
                          queryOptions
                        )
                      ),
                  ];
              }
            })();

            const results = await Promise.allSettled(queries.map(run => run()));
            for (const result of results) {
              if (result.status === 'rejected' && !isTimedOut() && Date.now() < deadlineAt) {
                reportSubOrganizationsPrefetchError(result.reason);
              }
            }
          },
          { deadlineAt }
        );
      },
    });
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <SubOrganizationsPage organizationId={id} activeSection={section} />
    </HydrationBoundary>
  );
}
