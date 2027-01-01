// Single source for cloud-agent repository provider queries, cache keys, and
// force-refresh flows. Scope routing uses the canonical organization-scope
// normalization everywhere so personal, blank, and organization scopes address
// the same procedures and keys across every picker, invalidation, and refresh.
//
// Bitbucket is organization-only: its reads are disabled without a valid
// organization scope and its force refresh is a no-op there.

import { type QueryClient } from '@tanstack/react-query';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { providerStatusOrganizationId } from '@/lib/hooks/provider-status-query';
import { type useTRPC } from '@/lib/trpc';

type RepositoryTrpc = ReturnType<typeof useTRPC>;

export type RepositoryProvider = 'github' | 'gitlab' | 'bitbucket';

export type RepositoryListInput = {
  forceRefresh: boolean;
  search?: string;
  limit?: number;
  offset?: number;
};

type RepositoryQueryOptions = { staleTime?: number };

type RepositoryQueryArgs = {
  organizationId: string | null | undefined;
  input: RepositoryListInput;
  options?: RepositoryQueryOptions;
};

/** How long provider repository lists stay fresh between explicit refreshes. */
export const REPOSITORY_QUERY_STALE_TIME_MS = 5 * 60 * 1000;

/** The canonical organization id a repository read addresses, or null for personal. */
export function repositoryScopeOrganizationId(
  organizationId: string | null | undefined
): string | null {
  return providerStatusOrganizationId(organizationId);
}

/** Whether a scope addresses an organization (the only scope Bitbucket serves). */
export function hasOrganizationRepositoryScope(organizationId: string | null | undefined): boolean {
  return repositoryScopeOrganizationId(organizationId) !== null;
}

export function githubRepositoryQueryOptions(
  trpc: RepositoryTrpc,
  { organizationId, input, options }: RepositoryQueryArgs
) {
  const scope = repositoryScopeOrganizationId(organizationId);
  return scope === null
    ? trpc.cloudAgentNext.listGitHubRepositories.queryOptions(input, options)
    : trpc.organizations.cloudAgentNext.listGitHubRepositories.queryOptions(
        { organizationId: scope, ...input },
        options
      );
}

export function gitlabRepositoryQueryOptions(
  trpc: RepositoryTrpc,
  { organizationId, input, options }: RepositoryQueryArgs
) {
  const scope = repositoryScopeOrganizationId(organizationId);
  return scope === null
    ? trpc.cloudAgentNext.listGitLabRepositories.queryOptions(input, options)
    : trpc.organizations.cloudAgentNext.listGitLabRepositories.queryOptions(
        { organizationId: scope, ...input },
        options
      );
}

export function bitbucketRepositoryQueryOptions(
  trpc: RepositoryTrpc,
  { organizationId, input, options }: RepositoryQueryArgs
) {
  const scope = repositoryScopeOrganizationId(organizationId) ?? '';
  return trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryOptions(
    { organizationId: scope, ...input },
    options
  );
}

export function githubRepositoryQueryKey(
  trpc: RepositoryTrpc,
  organizationId: string | null | undefined,
  input: RepositoryListInput
) {
  const scope = repositoryScopeOrganizationId(organizationId);
  return scope === null
    ? trpc.cloudAgentNext.listGitHubRepositories.queryKey(input)
    : trpc.organizations.cloudAgentNext.listGitHubRepositories.queryKey({
        organizationId: scope,
        ...input,
      });
}

export function gitlabRepositoryQueryKey(
  trpc: RepositoryTrpc,
  organizationId: string | null | undefined,
  input: RepositoryListInput
) {
  const scope = repositoryScopeOrganizationId(organizationId);
  return scope === null
    ? trpc.cloudAgentNext.listGitLabRepositories.queryKey(input)
    : trpc.organizations.cloudAgentNext.listGitLabRepositories.queryKey({
        organizationId: scope,
        ...input,
      });
}

export function bitbucketRepositoryQueryKey(
  trpc: RepositoryTrpc,
  organizationId: string | null | undefined,
  input: RepositoryListInput
) {
  const scope = repositoryScopeOrganizationId(organizationId) ?? '';
  return trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryKey({
    organizationId: scope,
    ...input,
  });
}

type RepositoryQueryClient = Pick<QueryClient, 'query' | 'setQueryData'>;

async function forceRefreshWithAuthFence<T>({
  epoch,
  queryClient,
  queryKey,
  load,
  validate,
}: {
  epoch: number;
  queryClient: RepositoryQueryClient;
  queryKey: readonly unknown[];
  load: () => Promise<T>;
  validate?: (fresh: T) => void;
}): Promise<void> {
  try {
    const fresh = await load();
    if (!isCurrentAuthEpoch(epoch) || isSignOutActive()) {
      return;
    }
    validate?.(fresh);
    queryClient.setQueryData(queryKey, fresh);
  } catch (error: unknown) {
    if (!isCurrentAuthEpoch(epoch) || isSignOutActive()) {
      return;
    }
    throw error;
  }
}

type ForceRefreshRepositoryProviderArgs = {
  trpc: RepositoryTrpc;
  queryClient: RepositoryQueryClient;
  provider: RepositoryProvider;
  organizationId: string | null | undefined;
  epoch?: number;
};

/**
 * Refreshes one provider's repository list on its force-fresh key and writes
 * the result into the normal cache key.
 *
 * The flow captures the auth epoch once, skips querying when the session is
 * already ending, and skips cache writes (and stale rejections) if sign-out or
 * an account switch happened before the response landed. A Bitbucket result
 * that is not `available` rejects without overwriting an existing available
 * cache while auth is still current.
 */
export async function forceRefreshRepositoryProvider({
  trpc,
  queryClient,
  provider,
  organizationId,
  epoch = currentAuthEpoch(),
}: ForceRefreshRepositoryProviderArgs): Promise<void> {
  if (!isCurrentAuthEpoch(epoch) || isSignOutActive()) {
    return;
  }
  const scope = repositoryScopeOrganizationId(organizationId);
  if (provider === 'bitbucket') {
    if (scope === null) {
      return;
    }
    await forceRefreshWithAuthFence({
      epoch,
      queryClient,
      queryKey: bitbucketRepositoryQueryKey(trpc, scope, { forceRefresh: false }),
      load: () =>
        queryClient.query({
          ...bitbucketRepositoryQueryOptions(trpc, {
            organizationId: scope,
            input: { forceRefresh: true },
          }),
          staleTime: 0,
        }),
      validate: fresh => {
        // A non-`available` force-fresh result is a refresh failure, not a
        // cacheable snapshot: writing it over an existing `available` cache
        // would clear good rows on a transient Bitbucket outage.
        if (fresh.status !== 'available') {
          throw new Error('Bitbucket repositories are not available');
        }
      },
    });
    return;
  }
  if (provider === 'github') {
    await forceRefreshWithAuthFence({
      epoch,
      queryClient,
      queryKey: githubRepositoryQueryKey(trpc, scope, { forceRefresh: false }),
      load: () =>
        queryClient.query({
          ...githubRepositoryQueryOptions(trpc, {
            organizationId: scope,
            input: { forceRefresh: true },
          }),
          staleTime: 0,
        }),
    });
    return;
  }
  await forceRefreshWithAuthFence({
    epoch,
    queryClient,
    queryKey: gitlabRepositoryQueryKey(trpc, scope, { forceRefresh: false }),
    load: () =>
      queryClient.query({
        ...gitlabRepositoryQueryOptions(trpc, {
          organizationId: scope,
          input: { forceRefresh: true },
        }),
        staleTime: 0,
      }),
  });
}
