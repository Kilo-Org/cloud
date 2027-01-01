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
import { useCallback, useMemo } from 'react';

import {
  mergeRepositoryOptions,
  nextRepositoryPageOffset,
  REPO_PICKER_PAGE_SIZE,
  type RepoOption,
  type RepoSource,
} from '@/components/profiles/repo-bindings-model';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';
import { useTRPC } from '@/lib/trpc';

import { type TriggerCapabilities } from './trigger-sandbox';

const NO_REPOSITORY_SOURCES: readonly RepoSource[] = [];
const NO_REPOSITORIES: RepoOption[] = [];

/** The GitHub repositories a trigger can run in, in the picker's option shape. */
export function useTriggerRepositories(
  organizationId: string | undefined,
  enabled: boolean,
  options: Readonly<{ search?: string }> = {}
) {
  const trpc = useTRPC();
  const search = options.search?.trim() ?? '';
  const baseInput = {
    forceRefresh: false,
    search,
    limit: REPO_PICKER_PAGE_SIZE,
  };
  const queryKey =
    organizationId === undefined
      ? trpc.cloudAgentNext.listGitHubRepositories.queryOptions(baseInput).queryKey
      : trpc.organizations.cloudAgentNext.listGitHubRepositories.queryOptions({
          organizationId,
          ...baseInput,
        }).queryKey;
  const query = useInfiniteQuery({
    queryKey,
    enabled,
    initialPageParam: 0,
    getNextPageParam: nextRepositoryPageOffset,
    queryFn: context => {
      const offset = Math.max(0, context.pageParam);
      const pageInput = { ...baseInput, offset };
      const pageOptions =
        organizationId === undefined
          ? trpc.cloudAgentNext.listGitHubRepositories.queryOptions(pageInput)
          : trpc.organizations.cloudAgentNext.listGitHubRepositories.queryOptions({
              organizationId,
              ...pageInput,
            });
      if (!pageOptions.queryFn) {
        throw new Error('Repository query is unavailable');
      }
      return pageOptions.queryFn({
        ...context,
        queryKey: pageOptions.queryKey,
        pageParam: context.pageParam as never,
      });
    },
  });
  const repositorySources = useMemo(
    () =>
      enabled
        ? (query.data?.pages.flatMap(page => page.repositories) ?? NO_REPOSITORY_SOURCES)
        : NO_REPOSITORY_SOURCES,
    [enabled, query.data]
  );
  const repositories = useMemo<RepoOption[]>(
    () => (enabled ? mergeRepositoryOptions(repositorySources, []) : NO_REPOSITORIES),
    [enabled, repositorySources]
  );
  const queryHasNextPage = query.hasNextPage;
  const queryIsFetchingNextPage = query.isFetchingNextPage;
  const queryFetchNextPage = query.fetchNextPage;
  const hasMore = enabled && queryHasNextPage;
  const isFetchingMore = enabled && queryIsFetchingNextPage;
  const loadMore = useCallback(() => {
    if (enabled && queryHasNextPage && !queryIsFetchingNextPage) {
      void queryFetchNextPage();
    }
  }, [enabled, queryHasNextPage, queryIsFetchingNextPage, queryFetchNextPage]);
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
    hasMore,
    isFetchingMore,
    loadMore,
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
