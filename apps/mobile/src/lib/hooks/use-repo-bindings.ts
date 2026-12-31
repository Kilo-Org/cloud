import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef } from 'react';
import { toast } from 'sonner-native';

import { pickReadError } from '@/components/profiles/profile-read-error-view';
import {
  appendRepositoryPages,
  REPO_PICKER_PAGE_SIZE,
  type RepoOption,
  type RepoPagesState,
  type RepoPickerProviders,
} from '@/components/profiles/repo-bindings-model';
import { withOrganization } from '@/lib/hooks/agent-profile-mutation-helpers';
import { type AgentRepoBinding } from '@/lib/hooks/agent-profile-types';
import { keepPreviousDataForQueryKey } from '@/lib/hooks/use-agent-profiles';
import { trpcClient, useTRPC } from '@/lib/trpc';

/** Stable empty fallbacks so an unsettled result is not a new array each render. */
const NO_BINDINGS: AgentRepoBinding[] = [];
const NO_REPOSITORIES: RepoOption[] = [];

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
      toast.error(error.message);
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

export type RepoOptionsQueryParams = Readonly<{
  search?: string;
  limit?: number;
  offset?: number;
}>;

/**
 * The merged GitHub + GitLab repository options the Add form's repo picker
 * shows. The queries run only while `enabled` (the picker is open), matching the
 * web dialog's lazy fetch. GitHub rows come first, then GitLab.
 *
 * Filtering and paging happen on the server over the cached provider snapshot:
 * each page of `limit` rows starts at `offset` (infinite paging advances it),
 * and the merged option list contains only the loaded pages.
 */
export function useRepoOptions(
  organizationId: string | undefined,
  enabled: boolean,
  params: RepoOptionsQueryParams = {}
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

  const github = useInfiniteQuery({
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
  const gitlab = useInfiniteQuery({
    queryKey:
      organizationId === undefined
        ? trpc.cloudAgentNext.listGitLabRepositories.queryKey(windowInput)
        : trpc.organizations.cloudAgentNext.listGitLabRepositories.queryKey({
            organizationId,
            ...windowInput,
          }),
    queryFn: ({ pageParam, signal }: { pageParam: number; signal: AbortSignal }) =>
      organizationId === undefined
        ? trpcClient.cloudAgentNext.listGitLabRepositories.query(
            { ...windowInput, offset: pageParam },
            { signal }
          )
        : trpcClient.organizations.cloudAgentNext.listGitLabRepositories.query(
            { organizationId, ...windowInput, offset: pageParam },
            { signal }
          ),
    initialPageParam: offset,
    getNextPageParam: (lastPage, _pages, lastPageParam) =>
      lastPage.hasMore === true ? lastPageParam + lastPage.repositories.length : undefined,
    enabled,
  });

  // Accumulate provider pages in arrival order so a late sibling page appends
  // below rows already on screen instead of shifting them.
  const queryIdentity = JSON.stringify([organizationId ?? null, search ?? null, limit, offset]);
  const pagesStateRef = useRef<{ identity: string; state: RepoPagesState } | null>(null);
  const repositories = useMemo(() => {
    if (!enabled) {
      pagesStateRef.current = null;
      return NO_REPOSITORIES;
    }
    const previous =
      pagesStateRef.current?.identity === queryIdentity ? pagesStateRef.current.state : null;
    const next = appendRepositoryPages(previous, github.data?.pages, gitlab.data?.pages);
    if (previous !== null && next === previous) {
      return previous.repositories.length === 0 ? NO_REPOSITORIES : previous.repositories;
    }
    pagesStateRef.current = { identity: queryIdentity, state: next };
    return next.repositories.length === 0 ? NO_REPOSITORIES : next.repositories;
  }, [enabled, queryIdentity, github.data, gitlab.data]);

  // A failed next page keeps its loaded pages and raises `isError`; that is a
  // footer failure with its own Retry, not a failed provider list.
  const githubFailed = github.isError && !github.isFetchNextPageError;
  const gitlabFailed = gitlab.isError && !gitlab.isFetchNextPageError;
  const providers = useMemo<RepoPickerProviders>(
    () => ({
      github: {
        isPending: enabled && github.isPending,
        isError: githubFailed,
        hasData: github.data !== undefined,
        error: github.error,
      },
      gitlab: {
        isPending: enabled && gitlab.isPending,
        isError: gitlabFailed,
        hasData: gitlab.data !== undefined,
        error: gitlab.error,
      },
    }),
    [
      enabled,
      github.isPending,
      githubFailed,
      github.data,
      github.error,
      gitlab.isPending,
      gitlabFailed,
      gitlab.data,
      gitlab.error,
    ]
  );

  return {
    repositories,
    providers,
    isLoading: enabled && (github.isPending || gitlab.isPending),
    isError: githubFailed || gitlabFailed,
    // Two parallel reads can fail for different reasons; the picker classifies
    // the terminal one, because that is the cause no retry can clear.
    error: pickReadError([github.error, gitlab.error]),
    isRefetching: github.isRefetching || gitlab.isRefetching,
    hasMore: github.hasNextPage || gitlab.hasNextPage,
    isLoadingMore: github.isFetchingNextPage || gitlab.isFetchingNextPage,
    isFetchNextPageError: github.isFetchNextPageError || gitlab.isFetchNextPageError,
    handleLoadMore: () => {
      // Auto-paging skips a provider whose next page failed so a persistent
      // failure never retries on scroll, while the healthy sibling keeps paging.
      if (github.hasNextPage && !github.isFetchingNextPage && !github.isFetchNextPageError) {
        void github.fetchNextPage();
      }
      if (gitlab.hasNextPage && !gitlab.isFetchingNextPage && !gitlab.isFetchNextPageError) {
        void gitlab.fetchNextPage();
      }
    },
    handleRetryFailedPage: () => {
      // Explicit footer Retry retries only the provider that failed, so a
      // healthy sibling does not advance an extra page in the same gesture.
      if (github.hasNextPage && !github.isFetchingNextPage && github.isFetchNextPageError) {
        void github.fetchNextPage();
      }
      if (gitlab.hasNextPage && !gitlab.isFetchingNextPage && gitlab.isFetchNextPageError) {
        void gitlab.fetchNextPage();
      }
    },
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
