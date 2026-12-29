import { notFound } from 'next/navigation';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { periodToDateRange } from '@/components/usage-analytics/date-range';
import { defaultGranularityForPeriod } from '@/components/usage-analytics/dashboard-state';
import { parseSubOrganizationPeopleSearchParams } from '@/lib/organizations/sub-organizations/people-filters';
import { SubOrganizationsPage } from '../SubOrganizationsPage';
import { isSubOrganizationSection } from '../sections';

/** A slow backend must not hold the page; the client loads what the server did not. */
const SUB_ORGANIZATIONS_PREFETCH_TIMEOUT_MS = 1500;
const DEFAULT_USAGE_PERIOD = '30d' as const;

type PageSearchParams = Record<string, string | string[] | undefined>;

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
    const deadlineAt = Date.now() + SUB_ORGANIZATIONS_PREFETCH_TIMEOUT_MS;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const prefetch = (async () => {
        const ctx = await createTRPCContext();
        if (Date.now() >= deadlineAt) return;
        const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
        const dateRange = periodToDateRange(DEFAULT_USAGE_PERIOD);
        const granularity = defaultGranularityForPeriod(DEFAULT_USAGE_PERIOD);
        const thirtyDayUsage = () =>
          trpc.organizations.subOrganizations.usage.queryOptions({
            organizationId: id,
            startDate: dateRange.startDate,
            endDate: dateRange.endDate,
            granularity,
          });

        const queries: Array<() => Promise<unknown>> = (() => {
          switch (section) {
            case 'overview':
              return [
                () =>
                  queryClient.query(
                    trpc.organizations.subOrganizations.overview.queryOptions({
                      organizationId: id,
                    })
                  ),
                () => queryClient.query(thirtyDayUsage()),
              ];
            case 'credits':
              return [
                () =>
                  queryClient.query(
                    trpc.organizations.subOrganizations.credits.queryOptions({
                      organizationId: id,
                    })
                  ),
                () => queryClient.query(thirtyDayUsage()),
              ];
            case 'usage':
              return [() => queryClient.query(thirtyDayUsage())];
            case 'people': {
              const filters = parseSubOrganizationPeopleSearchParams(toURLSearchParams(search));
              return [
                () =>
                  queryClient.query(
                    trpc.organizations.subOrganizations.people.queryOptions({
                      organizationId: id,
                      ...filters,
                    })
                  ),
              ];
            }
            case 'models':
              return [
                () =>
                  queryClient.query(
                    trpc.organizations.subOrganizations.modelPolicy.queryOptions({
                      organizationId: id,
                    })
                  ),
              ];
            case 'permissions':
              return [
                () =>
                  queryClient.query(
                    trpc.organizations.subOrganizations.permissions.queryOptions({
                      organizationId: id,
                    })
                  ),
              ];
          }
        })();

        const results = await Promise.allSettled(queries.map(run => run()));
        for (const result of results) {
          if (result.status === 'rejected') reportPrefetchError(result.reason);
        }
      })();
      void prefetch.catch(() => undefined);
      await Promise.race([
        prefetch,
        new Promise<void>(resolve => {
          timeout = setTimeout(() => {
            timedOut = true;
            resolve();
          }, SUB_ORGANIZATIONS_PREFETCH_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      if (!timedOut) reportPrefetchError(error);
    } finally {
      clearTimeout(timeout);
    }
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <SubOrganizationsPage organizationId={id} activeSection={section} />
    </HydrationBoundary>
  );
}
