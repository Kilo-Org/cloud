import { type useQueryClient } from '@tanstack/react-query';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { type useTRPC } from '@/lib/trpc';

export type RepositoryProvider = 'github' | 'gitlab' | 'bitbucket';

type AppTrpc = ReturnType<typeof useTRPC>;
type AppQueryClient = ReturnType<typeof useQueryClient>;

type RepositoryProviderScope = {
  organizationId: string | undefined;
  forceRefresh: boolean;
};

type RepositoryProviderQueryRequest = {
  forceRefresh: boolean;
  staleTime?: number;
};

type QueryRequestOptions = {
  staleTime?: number;
};

/**
 * The one organization-versus-personal scope rule for repository provider
 * lists: a non-empty organization id selects the organization procedure,
 * otherwise the personal procedure.
 */
function isOrganizationScope(organizationId: string | undefined): organizationId is string {
  return Boolean(organizationId);
}

function requestOptions(staleTime: number | undefined): QueryRequestOptions | undefined {
  return staleTime === undefined ? undefined : { staleTime };
}

export function githubRepositoryQueryOptions(
  trpc: AppTrpc,
  organizationId: string | undefined,
  { forceRefresh, staleTime }: RepositoryProviderQueryRequest
) {
  const options = requestOptions(staleTime);
  return isOrganizationScope(organizationId)
    ? trpc.organizations.cloudAgentNext.listGitHubRepositories.queryOptions(
        { organizationId, forceRefresh },
        options
      )
    : trpc.cloudAgentNext.listGitHubRepositories.queryOptions({ forceRefresh }, options);
}

export function gitlabRepositoryQueryOptions(
  trpc: AppTrpc,
  organizationId: string | undefined,
  { forceRefresh, staleTime }: RepositoryProviderQueryRequest
) {
  const options = requestOptions(staleTime);
  return isOrganizationScope(organizationId)
    ? trpc.organizations.cloudAgentNext.listGitLabRepositories.queryOptions(
        { organizationId, forceRefresh },
        options
      )
    : trpc.cloudAgentNext.listGitLabRepositories.queryOptions({ forceRefresh }, options);
}

/** Bitbucket is organization-only; the input carries an empty id without one. */
export function bitbucketRepositoryQueryOptions(
  trpc: AppTrpc,
  organizationId: string | undefined,
  { forceRefresh, staleTime }: RepositoryProviderQueryRequest
) {
  return trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryOptions(
    { organizationId: organizationId ?? '', forceRefresh },
    requestOptions(staleTime)
  );
}

/** The cache key paired with the provider query options. */
export function repositoryProviderQueryKey(
  trpc: AppTrpc,
  provider: RepositoryProvider,
  { organizationId, forceRefresh }: RepositoryProviderScope
) {
  if (provider === 'github') {
    return isOrganizationScope(organizationId)
      ? trpc.organizations.cloudAgentNext.listGitHubRepositories.queryKey({
          organizationId,
          forceRefresh,
        })
      : trpc.cloudAgentNext.listGitHubRepositories.queryKey({ forceRefresh });
  }
  if (provider === 'gitlab') {
    return isOrganizationScope(organizationId)
      ? trpc.organizations.cloudAgentNext.listGitLabRepositories.queryKey({
          organizationId,
          forceRefresh,
        })
      : trpc.cloudAgentNext.listGitLabRepositories.queryKey({ forceRefresh });
  }
  return trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryKey({
    organizationId: organizationId ?? '',
    forceRefresh,
  });
}

type RepositoryProviderQueryOptions =
  | ReturnType<typeof githubRepositoryQueryOptions>
  | ReturnType<typeof gitlabRepositoryQueryOptions>
  | ReturnType<typeof bitbucketRepositoryQueryOptions>;

type RepositoryProviderResult = Awaited<
  ReturnType<NonNullable<RepositoryProviderQueryOptions['queryFn']>>
>;

type FetchFreshRepositoryProviderParams = {
  queryClient: AppQueryClient;
  trpc: AppTrpc;
  provider: RepositoryProvider;
  organizationId: string | undefined;
};

function fetchFreshRepositoryProvider({
  queryClient,
  trpc,
  provider,
  organizationId,
}: FetchFreshRepositoryProviderParams): Promise<RepositoryProviderResult> {
  if (provider === 'github') {
    return queryClient.query({
      ...githubRepositoryQueryOptions(trpc, organizationId, { forceRefresh: true }),
      staleTime: 0,
    });
  }
  if (provider === 'gitlab') {
    return queryClient.query({
      ...gitlabRepositoryQueryOptions(trpc, organizationId, { forceRefresh: true }),
      staleTime: 0,
    });
  }
  return queryClient.query({
    ...bitbucketRepositoryQueryOptions(trpc, organizationId, { forceRefresh: true }),
    staleTime: 0,
  });
}

type ForceFreshRepositoryProviderParams = {
  queryClient: AppQueryClient;
  trpc: AppTrpc;
  provider: RepositoryProvider;
  organizationId: string | undefined;
  /** Captured before any request; defaults to the epoch at call time. */
  epoch?: number;
  /** Throws to reject a result that must not replace the cached list. */
  validate?: (fresh: RepositoryProviderResult) => void;
};

/**
 * Force-fresh a provider's repository list and write it into the normal
 * `forceRefresh: false` cache, fenced by the auth epoch and sign-out state
 * captured before the request. An account or sign-out transition that lands
 * while the request is in flight makes the helper skip both the cache write
 * and the failure report.
 */
export async function forceFreshRepositoryProvider({
  queryClient,
  trpc,
  provider,
  organizationId,
  epoch = currentAuthEpoch(),
  validate,
}: ForceFreshRepositoryProviderParams): Promise<void> {
  if (!isCurrentAuthEpoch(epoch) || isSignOutActive()) {
    return;
  }
  try {
    const fresh = await fetchFreshRepositoryProvider({
      queryClient,
      trpc,
      provider,
      organizationId,
    });
    if (!isCurrentAuthEpoch(epoch) || isSignOutActive()) {
      return;
    }
    validate?.(fresh);
    queryClient.setQueryData(
      repositoryProviderQueryKey(trpc, provider, { organizationId, forceRefresh: false }),
      fresh
    );
  } catch (error: unknown) {
    if (!isCurrentAuthEpoch(epoch) || isSignOutActive()) {
      return;
    }
    throw error;
  }
}
