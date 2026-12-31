/**
 * The choices the trigger form offers: a GitHub repository, that repository's
 * cloud environments, and the agent profiles the scope owns.
 *
 * Each read is scoped the same way the form's writes are: no organization id is
 * the caller's own GitHub installation and profiles, and an organization id
 * switches all three. The reads stay idle until the caller has what the query
 * needs (a resolved scope, a chosen repository), so a form that has not chosen a
 * repository never lists every environment of the account.
 */

import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import {
  mergeRepositoryOptions,
  REPO_PICKER_PAGE_SIZE,
  type RepoOption,
} from '@/components/profiles/repo-bindings-model';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';
import { trpcClient, useTRPC } from '@/lib/trpc';

import { type TriggerCapabilities } from './trigger-sandbox';

export type TriggerRepositoriesQueryParams = Readonly<{
  search?: string;
  limit?: number;
  offset?: number;
}>;

/**
 * The GitHub repositories a trigger can run in, in the picker's option shape.
 * Filtering and paging happen on the server; the merged list contains the
 * loaded pages.
 */
export function useTriggerRepositories(
  organizationId: string | undefined,
  enabled: boolean,
  params: TriggerRepositoriesQueryParams = {}
) {
  const trpc = useTRPC();
  const search = params.search;
  const limit = params.limit ?? REPO_PICKER_PAGE_SIZE;
  const offset = params.offset ?? 0;
  const windowInput = {
    forceRefresh: false,
    ...(search === undefined ? {} : { search }),
    limit,
    offset,
  };
  const query = useInfiniteQuery({
    queryKey:
      organizationId === undefined
        ? trpc.cloudAgentNext.listGitHubRepositories.queryKey(windowInput)
        : trpc.organizations.cloudAgentNext.listGitHubRepositories.queryKey({
            organizationId,
            ...windowInput,
          }),
    queryFn: ({ pageParam, signal }: { pageParam: number; signal: AbortSignal }) =>
      organizationId === undefined
        ? trpcClient.cloudAgentNext.listGitHubRepositories.query(
            { ...windowInput, offset: pageParam },
            { signal }
          )
        : trpcClient.organizations.cloudAgentNext.listGitHubRepositories.query(
            { organizationId, ...windowInput, offset: pageParam },
            { signal }
          ),
    initialPageParam: offset,
    getNextPageParam: (lastPage, _pages, lastPageParam) =>
      lastPage.hasMore === true ? lastPageParam + lastPage.repositories.length : undefined,
    enabled,
  });
  const repositories = useMemo<RepoOption[]>(
    () => mergeRepositoryOptions(query.data?.pages.flatMap(page => page.repositories) ?? [], []),
    [query.data]
  );
  return {
    repositories,
    isLoading: enabled && query.isPending,
    // React Query keeps `isError` true when a background refetch fails over
    // cached rows; the picker must only report a failure when it has no list
    // to show, so cached choices stay selectable, especially while offline.
    isError: enabled && query.data === undefined && query.isError,
    // The active query's error, so the picker can name the cause (an access
    // denial is not a server fault) instead of reporting every failure the same
    // way.
    error: query.error,
    hasMore: query.hasNextPage,
    isLoadingMore: query.isFetchingNextPage,
    isFetchNextPageError: query.isFetchNextPageError,
    handleLoadMore: () => {
      if (query.hasNextPage && !query.isFetchingNextPage && !query.isFetchNextPageError) {
        void query.fetchNextPage();
      }
    },
    handleRetryFailedPage: () => {
      if (query.hasNextPage && !query.isFetchingNextPage && query.isFetchNextPageError) {
        void query.fetchNextPage();
      }
    },
    refetch: () => {
      void query.refetch();
    },
  };
}

/**
 * The repository's environments. The trigger stores one environment id, so the
 * list is the repository's own: an environment of another repository fails the
 * server's ownership-and-repository check.
 */
export function useTriggerEnvironments(
  organizationId: string | undefined,
  repository: string,
  enabled = true
) {
  const trpc = useTRPC();
  const queryEnabled = enabled && repository.length > 0;
  const query = useQuery(
    trpc.cloudEnvironments.list.queryOptions(
      {
        repository: { platform: 'github', fullName: repository },
        ...(organizationId === undefined ? {} : { organizationId }),
      },
      { enabled: queryEnabled }
    )
  );
  const environments: EnvironmentSummaryRow[] = queryEnabled ? (query.data ?? []) : [];
  return {
    environments,
    isLoading: queryEnabled && query.isPending,
    // A failed background refetch over cached environments must not replace
    // the loaded list in the picker.
    isError: queryEnabled && query.data === undefined && query.isError,
    refetch: () => {
      void query.refetch();
    },
  };
}

/**
 * The organization's sandbox selection capabilities for the trigger form.
 * Personal triggers have no organization sandbox, so the query stays disabled
 * and the form hides the Sandbox field.
 */
export function useTriggerCapabilities(
  organizationId: string | undefined,
  githubRepo: string,
  enabled = true
) {
  const trpc = useTRPC();
  const queryEnabled = enabled && organizationId !== undefined;
  const query = useQuery(
    organizationId === undefined
      ? {
          queryKey: [['webhookTriggers', 'capabilities'], { type: 'query' }] as const,
          queryFn: (): Promise<TriggerCapabilities> =>
            Promise.resolve({
              canSetSandboxAllocation: false,
              sandboxSelection: undefined,
            }),
          enabled: false,
        }
      : trpc.webhookTriggers.capabilities.queryOptions(
          {
            organizationId,
            ...(githubRepo.length > 0 ? { githubRepo } : {}),
          },
          { enabled: queryEnabled }
        )
  );
  const isLoading = queryEnabled && query.isPending;
  // A failed request keeps the error through a retry and over cached options:
  // the form must block changed selections until a fresh read succeeds.
  const isError = queryEnabled && query.isError;
  return {
    canSetSandboxAllocation: queryEnabled && query.data?.canSetSandboxAllocation === true,
    sandboxSelection: queryEnabled ? query.data?.sandboxSelection : undefined,
    isLoading,
    isError,
    refetch: () => {
      void query.refetch();
    },
  };
}

export type TriggerProfileOption = Readonly<{ id: string; name: string }>;

/** The scope's agent profiles, as the form's profile picker names them. */
export function useTriggerProfiles(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  const query = useQuery(
    trpc.agentProfiles.list.queryOptions(organizationId === undefined ? {} : { organizationId }, {
      enabled,
    })
  );
  const profiles = useMemo<TriggerProfileOption[]>(
    () => (query.data ?? []).map(profile => ({ id: profile.id, name: profile.name })),
    [query.data]
  );
  return {
    profiles,
    isLoading: enabled && query.isPending,
    // A failed background refetch over cached profiles must not replace the
    // loaded list in the picker.
    isError: enabled && query.data === undefined && query.isError,
    refetch: () => {
      void query.refetch();
    },
  };
}
