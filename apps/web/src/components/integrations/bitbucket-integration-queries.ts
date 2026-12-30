import type { QueryClient } from '@tanstack/react-query';
import type { useTRPC } from '@/lib/trpc/utils';

type BitbucketTRPC = ReturnType<typeof useTRPC>;

export type BitbucketIntegrationQueryKey = 'status' | 'repositories' | 'readiness';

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
      includeRepositoriesPreview: true,
    }),
    repositories: trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryKey(input),
    readiness: trpc.organizations.reviewAgent.getBitbucketReadiness.queryKey(input),
  };
}

export function invalidateBitbucketIntegrationQueries(
  queryClient: Pick<QueryClient, 'invalidateQueries'>,
  keys: BitbucketIntegrationQueryKeys,
  targets: readonly BitbucketIntegrationQueryKey[] = ['status', 'repositories', 'readiness']
): Promise<unknown[]> {
  return Promise.all(
    targets.map(target => queryClient.invalidateQueries({ queryKey: keys[target] }))
  );
}
