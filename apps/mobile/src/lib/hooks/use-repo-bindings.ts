import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { pickReadError } from '@/components/profiles/profile-read-error-view';
import {
  mergeRepositoryOptions,
  nextRepositoryPageOffset,
  REPO_PICKER_PAGE_SIZE,
  type RepoOption,
  type RepoPickerProviders,
  type RepoSource,
} from '@/components/profiles/repo-bindings-model';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { withOrganization } from '@/lib/hooks/agent-profile-mutation-helpers';
import { type AgentRepoBinding } from '@/lib/hooks/agent-profile-types';
import { keepPreviousDataForQueryKey } from '@/lib/hooks/use-agent-profiles';
import { useTRPC } from '@/lib/trpc';

/** Stable empty fallbacks so an unsettled result is not a new array each render. */
const NO_BINDINGS: AgentRepoBinding[] = [];
const NO_REPOSITORIES: RepoOption[] = [];
const NO_REPOSITORY_SOURCES: readonly RepoSource[] = [];

/**
 * The repo bindings for a context. Personal context reads
 * `listRepoBindings({})`; org context carries `organizationId`, exactly like
 * every other `agentProfiles.*` input.
 *
 * `placeholderData` keeps the rows across a refetch of the same key, so the
 * list never blanks while an unbind reconciles; a different key (an
 * organization switch) starts empty instead of showing another scope's rows
 * while `useRepoBindingMutations` already targets the new scope. `isLoading` is
 * `isPending`, not React Query v5's `isLoading`, so an offline first fetch still
 * counts as unloaded rather than empty.
 */
export function useRepoBindings(organizationId?: string, profileId?: string) {
  const trpc = useTRPC();
  const options = trpc.agentProfiles.listRepoBindings.queryOptions({
    ...(organizationId === undefined ? {} : { organizationId }),
    ...(profileId === undefined ? {} : { profileId }),
  });
  const query = useQuery({
    ...options,
    placeholderData: keepPreviousDataForQueryKey(options.queryKey),
    networkMode: 'always',
    // `networkMode: 'always'` also disables the derived reconnect refetch
    // (`@tanstack/query-core` sets `refetchOnReconnect = networkMode !==
    // 'always'` when the option is undefined), so re-enable it unconditionally:
    // a connectivity blip must recover the pins without waiting for the
    // freshness window.
    refetchOnReconnect: 'always',
  });

  return {
    bindings: query.data ?? NO_BINDINGS,
    isLoading: query.isPending,
    isError: query.isError,
    error: query.error,
    isRefetching: query.isRefetching,
    refetch: query.refetch,
  };
}

/**
 * The bind and unbind mutations. Each carries the hook's organization context,
 * toasts a failed server call exactly once (the screen only fills in a fallback
 * when the server sent no readable message), and invalidates the
 * `listRepoBindings` namespace so both the bindings list and the Overview pins
 * section reconcile with server truth.
 */
export function useRepoBindingMutations(organizationId?: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const bindingsFilter = trpc.agentProfiles.listRepoBindings.pathFilter();

  // `networkMode: 'always'` keeps a bind or unbind settling while the online
  // manager is offline (NetInfo can misreport while the backend is reachable):
  // the request either succeeds or fails fast, so `isPending` can never stick.
  const callbacks = {
    networkMode: 'always' as const,
    onSuccess: () => {
      void queryClient.invalidateQueries(bindingsFilter);
    },
    onError: (error: { message: string }) => {
      announcingToast.error(error.message);
    },
  };

  const bind = useMutation(
    withOrganization(trpc.agentProfiles.bindToRepo.mutationOptions(callbacks), organizationId)
  );
  const unbind = useMutation(
    withOrganization(trpc.agentProfiles.unbindRepo.mutationOptions(callbacks), organizationId)
  );

  return { bind, unbind };
}

/**
 * The merged GitHub + GitLab repository options the Add form's repo picker
 * shows. The queries run only while `enabled` (the picker is open), matching the
 * web dialog's lazy fetch. GitHub rows come first, then GitLab. Filtering and
 * pagination run over the cached provider snapshot so the client only merges
 * the current page.
 */
export function useRepoOptions(
  organizationId: string | undefined,
  enabled: boolean,
  options: Readonly<{ search?: string }> = {}
) {
  const trpc = useTRPC();
  const search = options.search?.trim() ?? '';
  const baseInput = {
    forceRefresh: false,
    ...(search === '' ? {} : { search }),
    limit: REPO_PICKER_PAGE_SIZE,
  };

  const githubQueryKey =
    organizationId === undefined
      ? trpc.cloudAgentNext.listGitHubRepositories.queryOptions(baseInput).queryKey
      : trpc.organizations.cloudAgentNext.listGitHubRepositories.queryOptions({
          organizationId,
          ...baseInput,
        }).queryKey;
  const github = useInfiniteQuery({
    queryKey: githubQueryKey,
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

  const gitlabQueryKey =
    organizationId === undefined
      ? trpc.cloudAgentNext.listGitLabRepositories.queryOptions(baseInput).queryKey
      : trpc.organizations.cloudAgentNext.listGitLabRepositories.queryOptions({
          organizationId,
          ...baseInput,
        }).queryKey;
  const gitlab = useInfiniteQuery({
    queryKey: gitlabQueryKey,
    enabled,
    initialPageParam: 0,
    getNextPageParam: nextRepositoryPageOffset,
    queryFn: context => {
      const offset = Math.max(0, context.pageParam);
      const pageInput = { ...baseInput, offset };
      const pageOptions =
        organizationId === undefined
          ? trpc.cloudAgentNext.listGitLabRepositories.queryOptions(pageInput)
          : trpc.organizations.cloudAgentNext.listGitLabRepositories.queryOptions({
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

  const githubRepositories = useMemo(
    () =>
      enabled
        ? (github.data?.pages.flatMap(page => page.repositories) ?? NO_REPOSITORY_SOURCES)
        : NO_REPOSITORY_SOURCES,
    [enabled, github.data]
  );
  const gitlabRepositories = useMemo(
    () =>
      enabled
        ? (gitlab.data?.pages.flatMap(page => page.repositories) ?? NO_REPOSITORY_SOURCES)
        : NO_REPOSITORY_SOURCES,
    [enabled, gitlab.data]
  );
  const repositories = useMemo(
    () =>
      enabled ? mergeRepositoryOptions(githubRepositories, gitlabRepositories) : NO_REPOSITORIES,
    [enabled, githubRepositories, gitlabRepositories]
  );

  const providers = useMemo<RepoPickerProviders>(
    () => ({
      github: {
        isPending: enabled && github.isPending,
        isError: github.isError,
        hasData: github.data !== undefined,
        error: github.error,
      },
      gitlab: {
        isPending: enabled && gitlab.isPending,
        isError: gitlab.isError,
        hasData: gitlab.data !== undefined,
        error: gitlab.error,
      },
    }),
    [
      enabled,
      github.isPending,
      github.isError,
      github.data,
      github.error,
      gitlab.isPending,
      gitlab.isError,
      gitlab.data,
      gitlab.error,
    ]
  );

  const githubHasNextPage = github.hasNextPage;
  const githubIsFetchingNextPage = github.isFetchingNextPage;
  const githubFetchNextPage = github.fetchNextPage;
  const gitlabHasNextPage = gitlab.hasNextPage;
  const gitlabIsFetchingNextPage = gitlab.isFetchingNextPage;
  const gitlabFetchNextPage = gitlab.fetchNextPage;
  const hasMore = enabled && (githubHasNextPage || gitlabHasNextPage);
  const isFetchingMore = enabled && (githubIsFetchingNextPage || gitlabIsFetchingNextPage);
  const loadMore = useCallback(() => {
    if (!enabled) {
      return;
    }
    if (githubHasNextPage && !githubIsFetchingNextPage) {
      void githubFetchNextPage();
    }
    if (gitlabHasNextPage && !gitlabIsFetchingNextPage) {
      void gitlabFetchNextPage();
    }
  }, [
    enabled,
    githubHasNextPage,
    githubIsFetchingNextPage,
    githubFetchNextPage,
    gitlabHasNextPage,
    gitlabIsFetchingNextPage,
    gitlabFetchNextPage,
  ]);

  return {
    repositories,
    providers,
    isLoading: enabled && (github.isPending || gitlab.isPending),
    isError: github.isError || gitlab.isError,
    // Two parallel reads can fail for different reasons; the picker classifies
    // the terminal one, because that is the cause no retry can clear.
    error: pickReadError([github.error, gitlab.error]),
    isRefetching: github.isRefetching || gitlab.isRefetching,
    hasMore,
    isFetchingMore,
    loadMore,
    refetch: () => {
      // Retry only the providers that have not succeeded yet, so a healthy
      // provider's rows stay in place instead of blanking during a refetch.
      if (github.isPending || github.isError) {
        void github.refetch();
      }
      if (gitlab.isPending || gitlab.isError) {
        void gitlab.refetch();
      }
    },
  };
}
