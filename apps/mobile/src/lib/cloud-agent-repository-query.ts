import { type QueryClient, type QueryKey } from '@tanstack/react-query';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { providerStatusOrganizationId } from '@/lib/hooks/provider-status-query';
import { type useTRPC } from '@/lib/trpc';

type RepositoryTrpc = ReturnType<typeof useTRPC>;
type RepositoryQueryClient = Pick<QueryClient, 'query' | 'setQueryData'>;
export type RepositoryQueryProvider = 'github' | 'gitlab' | 'bitbucket';

// `ReturnType` on the overloaded `queryOptions` loses the concrete `DataTag`
// output type, so restore the procedure's own `queryKey` type on the options.
type WithProcedureQueryKey<
  Procedure extends {
    queryKey: (input?: never) => object;
    queryOptions: (...args: never[]) => object;
  },
> = {
  queryKey: ReturnType<Procedure['queryKey']>;
  queryFn: ReturnType<Procedure['queryOptions']> extends { queryFn?: infer QueryFn }
    ? QueryFn
    : never;
};
type GitHubProcedure = RepositoryTrpc['cloudAgentNext']['listGitHubRepositories'];
type GitHubOrgProcedure =
  RepositoryTrpc['organizations']['cloudAgentNext']['listGitHubRepositories'];
type GitHubQueryOptions =
  | WithProcedureQueryKey<GitHubProcedure>
  | WithProcedureQueryKey<GitHubOrgProcedure>;
type GitLabProcedure = RepositoryTrpc['cloudAgentNext']['listGitLabRepositories'];
type GitLabOrgProcedure =
  RepositoryTrpc['organizations']['cloudAgentNext']['listGitLabRepositories'];
type GitLabQueryOptions =
  | WithProcedureQueryKey<GitLabProcedure>
  | WithProcedureQueryKey<GitLabOrgProcedure>;
type BitbucketProcedure =
  RepositoryTrpc['organizations']['cloudAgentNext']['listBitbucketRepositories'];
type BitbucketQueryOptions = WithProcedureQueryKey<BitbucketProcedure>;
type RepositoryQueryOptions = GitHubQueryOptions | GitLabQueryOptions | BitbucketQueryOptions;

type RepositoryProviderQueryArgs = {
  trpc: RepositoryTrpc;
  organizationId: string | undefined;
  forceRefresh: boolean;
  requestOptions?: { staleTime?: number };
};

// Single construction path for cloudAgentNext repository queries and keys.
// Scope routing always goes through providerStatusOrganizationId; Bitbucket is
// organization-only and its personal caller receives a disabled empty-id query.
export function repositoryProviderQueryOptions(
  args: RepositoryProviderQueryArgs & { provider: 'github' }
): GitHubQueryOptions;
export function repositoryProviderQueryOptions(
  args: RepositoryProviderQueryArgs & { provider: 'gitlab' }
): GitLabQueryOptions;
export function repositoryProviderQueryOptions(
  args: RepositoryProviderQueryArgs & { provider: 'bitbucket' }
): BitbucketQueryOptions;
export function repositoryProviderQueryOptions(
  args: RepositoryProviderQueryArgs & { provider: RepositoryQueryProvider }
): RepositoryQueryOptions;
export function repositoryProviderQueryOptions({
  trpc,
  provider,
  organizationId,
  forceRefresh,
  requestOptions,
}: RepositoryProviderQueryArgs & { provider: RepositoryQueryProvider }): RepositoryQueryOptions {
  const orgId = providerStatusOrganizationId(organizationId);
  if (provider === 'github') {
    const options = orgId
      ? trpc.organizations.cloudAgentNext.listGitHubRepositories.queryOptions(
          { organizationId: orgId, forceRefresh },
          requestOptions
        )
      : trpc.cloudAgentNext.listGitHubRepositories.queryOptions({ forceRefresh }, requestOptions);
    return options as GitHubQueryOptions;
  }
  if (provider === 'gitlab') {
    const options = orgId
      ? trpc.organizations.cloudAgentNext.listGitLabRepositories.queryOptions(
          { organizationId: orgId, forceRefresh },
          requestOptions
        )
      : trpc.cloudAgentNext.listGitLabRepositories.queryOptions({ forceRefresh }, requestOptions);
    return options as GitLabQueryOptions;
  }
  const options = trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryOptions(
    { organizationId: orgId ?? '', forceRefresh },
    requestOptions
  );
  return options as BitbucketQueryOptions;
}

export function repositoryProviderQueryKey({
  trpc,
  provider,
  organizationId,
  forceRefresh,
}: {
  trpc: RepositoryTrpc;
  provider: RepositoryQueryProvider;
  organizationId: string | undefined;
  forceRefresh: boolean;
}): QueryKey {
  const orgId = providerStatusOrganizationId(organizationId);
  if (provider === 'github') {
    return orgId
      ? trpc.organizations.cloudAgentNext.listGitHubRepositories.queryKey({
          organizationId: orgId,
          forceRefresh,
        })
      : trpc.cloudAgentNext.listGitHubRepositories.queryKey({ forceRefresh });
  }
  if (provider === 'gitlab') {
    return orgId
      ? trpc.organizations.cloudAgentNext.listGitLabRepositories.queryKey({
          organizationId: orgId,
          forceRefresh,
        })
      : trpc.cloudAgentNext.listGitLabRepositories.queryKey({ forceRefresh });
  }
  return trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryKey({
    organizationId: orgId ?? '',
    forceRefresh,
  });
}

export type RepositoryRefreshResult = { status?: unknown };

// Fetches force-fresh repositories under the captured auth epoch and writes
// them to the normal cache only while that epoch is current and sign-out is
// inactive. Stale results and rejections are swallowed.
export async function refreshRepositoryProvider({
  queryClient,
  trpc,
  provider,
  organizationId,
  epoch = currentAuthEpoch(),
  validate,
}: {
  queryClient: RepositoryQueryClient;
  trpc: RepositoryTrpc;
  provider: RepositoryQueryProvider;
  organizationId: string | undefined;
  epoch?: number;
  validate?: (fresh: RepositoryRefreshResult) => void;
}): Promise<void> {
  if (provider === 'bitbucket' && providerStatusOrganizationId(organizationId) === null) {
    return;
  }
  if (!isCurrentAuthEpoch(epoch) || isSignOutActive()) {
    return;
  }
  try {
    const options = repositoryProviderQueryOptions({
      trpc,
      provider,
      organizationId,
      forceRefresh: true,
    });
    const fresh = (await queryClient.query({
      // The provider overloads narrow `options`, but the shared path carries a
      // dynamic provider; the runtime object still holds the full query options.
      ...(options as { queryKey: readonly unknown[] }),
      staleTime: 0,
    })) as RepositoryRefreshResult;
    if (!isCurrentAuthEpoch(epoch) || isSignOutActive()) {
      return;
    }
    validate?.(fresh);
    queryClient.setQueryData(
      repositoryProviderQueryKey({ trpc, provider, organizationId, forceRefresh: false }),
      fresh
    );
  } catch (error: unknown) {
    if (!isCurrentAuthEpoch(epoch) || isSignOutActive()) {
      return;
    }
    throw error;
  }
}
