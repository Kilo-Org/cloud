import { Suspense } from 'react';
import {
  dehydrate,
  HydrationBoundary,
  QueryClient,
  type DehydratedState,
} from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import { rootRouter } from '@/routers/root-router';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import { getRequestSecurityAgentConfigPromise } from '@/lib/security-agent/server-prefetch-cache';
import { GetFindingInputSchema } from '@/lib/security-agent/core/schemas';
import { SecurityFindingsPage } from '@/components/security-agent/SecurityFindingsPage';
import {
  buildSecurityFindingsListInput,
  hasSlaOnlySecurityFindingFilter,
  parseSecurityFindingsRouteState,
} from '@/components/security-agent/security-findings-query';

type PageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

type QueryOutcome<T> = { status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown };

type SecurityConfigStatus = {
  isEnabled?: boolean;
  slaEnabled?: boolean;
};

function isSecurityConfigStatus(value: unknown): value is SecurityConfigStatus {
  return typeof value === 'object' && value !== null;
}

const EMPTY_HYDRATION_STATE: DehydratedState = { mutations: [], queries: [] };

function settleQuery<T>(
  promise: Promise<T>,
  options?: { ignoreNotFound?: boolean; reportError?: boolean }
): Promise<QueryOutcome<T>> {
  return promise.then(
    value => ({ status: 'fulfilled', value }),
    reason => {
      if (options?.ignoreNotFound && reason instanceof TRPCError && reason.code === 'NOT_FOUND') {
        return { status: 'rejected', reason };
      }
      if (options?.reportError !== false) reportServerPrefetchError(reason);
      return { status: 'rejected', reason };
    }
  );
}

function toURLSearchParams(params: Record<string, string | string[] | undefined>): URLSearchParams {
  const searchParams = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const entry of value) searchParams.append(key, entry);
    } else if (value !== undefined) {
      searchParams.set(key, value);
    }
  }
  return searchParams;
}

async function prefetchOrgFindings({
  organizationId,
  resolvedAuth,
  searchParams,
}: {
  organizationId: string;
  resolvedAuth: GetAuthResponse;
  searchParams: Record<string, string | string[] | undefined>;
}) {
  const routeState = parseSecurityFindingsRouteState(toURLSearchParams(searchParams));
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const hasValidFindingId =
    routeState.findingIdParam !== undefined &&
    GetFindingInputSchema.safeParse({ id: routeState.findingIdParam }).success;

  await runBoundedServerPrefetch({
    queryClient,
    reportErrorsAfterTimeout: true,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      const ctx = await createTRPCContext({ resolvedAuth });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const queryOptions = { trpc: { abortOnUnmount: true } };
      const ownerInput = { organizationId };

      const statsResult = settleQuery(
        queryClient.query(
          trpc.organizations.securityAgent.getStats.queryOptions(ownerInput, queryOptions)
        )
      );
      const lastSyncResult = settleQuery(
        queryClient.query(
          trpc.organizations.securityAgent.getLastSyncTime.queryOptions(
            {
              ...ownerInput,
              repoFullName: routeState.filters.repoFullName ?? undefined,
            },
            queryOptions
          )
        )
      );
      const findingResult = hasValidFindingId
        ? settleQuery(
            queryClient.query(
              trpc.organizations.securityAgent.getFinding.queryOptions(
                { ...ownerInput, id: routeState.findingIdParam ?? '' },
                queryOptions
              )
            ),
            { ignoreNotFound: true }
          )
        : undefined;

      const prefetchListFindings = (slaEnabled: boolean) =>
        settleQuery(
          queryClient.query(
            trpc.organizations.securityAgent.listFindings.queryOptions(
              {
                ...ownerInput,
                ...buildSecurityFindingsListInput({
                  filters: routeState.filters,
                  slaEnabled,
                  page: 1,
                }),
              },
              queryOptions
            )
          )
        );

      if (!hasSlaOnlySecurityFindingFilter(routeState.filters)) {
        const listResult = prefetchListFindings(true);
        await Promise.all([
          statsResult,
          lastSyncResult,
          listResult,
          ...(findingResult ? [findingResult] : []),
        ]);
        return;
      }

      const sharedConfigPromise = getRequestSecurityAgentConfigPromise(organizationId);
      const configResult = await settleQuery(
        sharedConfigPromise ??
          queryClient.query(
            trpc.organizations.securityAgent.getConfig.queryOptions(ownerInput, queryOptions)
          ),
        { reportError: sharedConfigPromise === undefined }
      );
      if (isTimedOut()) return;

      if (
        configResult.status === 'fulfilled' &&
        isSecurityConfigStatus(configResult.value) &&
        configResult.value.isEnabled === false
      ) {
        await Promise.all([statsResult, lastSyncResult, ...(findingResult ? [findingResult] : [])]);
        return;
      }

      if (configResult.status === 'rejected') {
        // The client treats a config read failure as an unknown agent state and
        // keeps findings queries disabled, so do not hydrate an SLA-resolved list.
        await Promise.all([statsResult, lastSyncResult, ...(findingResult ? [findingResult] : [])]);
        return;
      }

      const slaEnabled = isSecurityConfigStatus(configResult.value)
        ? (configResult.value.slaEnabled ?? true)
        : true;
      const listResult = prefetchListFindings(slaEnabled);
      await Promise.all([
        statsResult,
        lastSyncResult,
        listResult,
        ...(findingResult ? [findingResult] : []),
      ]);
    },
  });

  const state = dehydrate(queryClient);
  // The request-local client only existed to seed the prefetched queries.
  queryClient.clear();
  return state;
}

async function PrefetchedOrgFindings({ params, searchParams }: PageProps) {
  let organizationId: string;
  try {
    const { id } = await params;
    organizationId = decodeURIComponent(id);
  } catch {
    return (
      <HydrationBoundary state={EMPTY_HYDRATION_STATE}>
        <SecurityFindingsPage />
      </HydrationBoundary>
    );
  }

  const resolvedSearchParams = (await searchParams) ?? {};
  // getServerComponentAuth is request-cached, so this reuses the identity
  // already resolved by the layout instead of authenticating again.
  const auth = await getServerComponentAuth();
  const authorized = await getAuthorizedOrgContext(organizationId, undefined, {
    surface: 'server-component',
    resolvedAuth: auth,
  });
  if (!authorized.success) {
    return (
      <HydrationBoundary state={EMPTY_HYDRATION_STATE}>
        <SecurityFindingsPage />
      </HydrationBoundary>
    );
  }

  // Seed the findings queries so the route paints data on first render instead
  // of waiting on a post-hydration client waterfall. A failed or slow prefetch
  // is non-fatal: the client queries still fetch and retry.
  const state = await prefetchOrgFindings({
    organizationId: authorized.data.organization.id,
    resolvedAuth: auth,
    searchParams: resolvedSearchParams,
  });

  return (
    <HydrationBoundary state={state}>
      <SecurityFindingsPage />
    </HydrationBoundary>
  );
}

export default function OrgFindingsPage(props: PageProps) {
  return (
    <Suspense
      fallback={
        <div className="text-muted-foreground block py-16 text-center text-sm">
          Loading findings...
        </div>
      }
    >
      <PrefetchedOrgFindings {...props} />
    </Suspense>
  );
}
