import type { QueryClient } from '@tanstack/react-query';
import type { useTRPC } from '@/lib/trpc/utils';

type BitbucketTRPC = ReturnType<typeof useTRPC>;

export type BitbucketIntegrationQueryKey =
  | 'status'
  | 'repositories'
  | 'readiness'
  | 'cachedRepositories';

export type BitbucketIntegrationQueryKeys = Record<
  BitbucketIntegrationQueryKey,
  readonly unknown[]
>;

export function getBitbucketIntegrationQueryKeys(
  trpc: BitbucketTRPC,
  organizationId: string
): BitbucketIntegrationQueryKeys {
  const input = { organizationId };
  return {
    status: trpc.organizations.bitbucket.getStatus.queryKey({
      organizationId,
      includeRepositories: false,
    }),
    // Omitting offset/limit makes this a prefix key that matches every cached
    // repository page for the organization.
    cachedRepositories: trpc.organizations.bitbucket.listCachedRepositories.queryKey({
      organizationId,
    }),
    repositories: trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryKey(input),
    readiness: trpc.organizations.reviewAgent.getBitbucketReadiness.queryKey(input),
  };
}

export function invalidateBitbucketIntegrationQueries(
  queryClient: Pick<QueryClient, 'invalidateQueries'>,
  keys: BitbucketIntegrationQueryKeys,
  targets: readonly BitbucketIntegrationQueryKey[] = [
    'status',
    'repositories',
    'readiness',
    'cachedRepositories',
  ]
): Promise<unknown[]> {
  return Promise.all(
    targets.map(target => queryClient.invalidateQueries({ queryKey: keys[target] }))
  );
}
