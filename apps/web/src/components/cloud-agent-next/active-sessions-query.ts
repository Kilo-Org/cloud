import { skipToken, type QueryClient } from '@tanstack/react-query';
import type { TRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';

type ActiveSessionsTrpc = Pick<TRPCOptionsProxy<RootRouter>, 'activeSessions'>;

export function activeSessionsListOptions(
  trpc: ActiveSessionsTrpc,
  scope: { organizationId?: string; tenant?: string | null },
  skipBatch = false
) {
  const { organizationId, tenant } = scope;
  const input =
    organizationId !== undefined && tenant !== organizationId
      ? skipToken
      : tenant === undefined
        ? undefined
        : { organizationId: tenant };
  return trpc.activeSessions.list.queryOptions(input, {
    trpc: skipBatch ? { context: { skipBatch: true } } : undefined,
  });
}

export function activeSessionsForResolution(
  trpc: ActiveSessionsTrpc,
  queryClient: QueryClient,
  organizationId?: string
) {
  const options = activeSessionsListOptions(trpc, { organizationId }, true);
  return {
    readCachedActiveSessions: () =>
      options.queryFn === skipToken
        ? []
        : (queryClient.getQueryData(options.queryKey)?.sessions ?? []),
    listActiveSessions: async () => {
      const { queryFn } = options;
      return queryFn === skipToken
        ? { sessions: [] }
        : queryClient.query({
            ...options,
            queryFn,
            staleTime: 5000,
            retry: false,
            networkMode: 'always',
          });
    },
  };
}
