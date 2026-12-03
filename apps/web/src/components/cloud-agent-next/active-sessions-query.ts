import { skipToken, type QueryClient } from '@tanstack/react-query';
import type { TRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';

type ActiveSessionsTrpc = Pick<TRPCOptionsProxy<RootRouter>, 'activeSessions'>;
type ListOptions = Parameters<ActiveSessionsTrpc['activeSessions']['list']['queryOptions']>[1];

export function activeSessionsListOptions(
  trpc: ActiveSessionsTrpc,
  scope: { organizationId?: string; tenant?: string | null },
  options?: ListOptions
) {
  const { organizationId, tenant } = scope;
  if (organizationId !== undefined && tenant !== organizationId) {
    return trpc.activeSessions.list.queryOptions(skipToken, { ...options, enabled: false });
  }
  return trpc.activeSessions.list.queryOptions(
    tenant === undefined ? undefined : { organizationId: tenant },
    options
  );
}

export function activeSessionsForResolution(
  trpc: ActiveSessionsTrpc,
  queryClient: QueryClient,
  organizationId?: string
) {
  const options = activeSessionsListOptions(
    trpc,
    { organizationId },
    {
      trpc: { context: { skipBatch: true } },
      staleTime: 5000,
      retry: false,
      networkMode: 'always',
    }
  );
  return {
    readCachedActiveSessions: () =>
      options.queryFn === skipToken
        ? []
        : (queryClient.getQueryData(options.queryKey)?.sessions ?? []),
    listActiveSessions: async () => {
      const { queryFn } = options;
      return queryFn === skipToken ? { sessions: [] } : queryClient.query({ ...options, queryFn });
    },
  };
}
