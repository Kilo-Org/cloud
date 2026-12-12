import { skipToken, type QueryClient } from '@tanstack/react-query';
import type { TRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';
import { useBrowserStatus, useUtsBrowserStatus } from '@/components/auth/UtsSessionProvider';
import { useBrowserSessionMode } from '@/lib/auth/browser-sign-out';

type ActiveSessionsTrpc = Pick<TRPCOptionsProxy<RootRouter>, 'activeSessions'>;

export function useActiveSessionsBrowserFamily() {
  const mode = useBrowserSessionMode();
  const browser = useUtsBrowserStatus();
  const status = useBrowserStatus();
  if (mode === 'unresolved' || status !== 'authenticated') return null;
  return browser?.family ?? (mode === 'nextauth' ? 'nextauth' : null);
}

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
  organizationId: string | undefined,
  readTenant: () => string | undefined
) {
  const options = () =>
    activeSessionsListOptions(trpc, { organizationId, tenant: readTenant() }, true);
  return {
    readCachedActiveSessions: () => {
      const read = options();
      return read.queryFn === skipToken
        ? []
        : (queryClient.getQueryData(read.queryKey)?.sessions ?? []);
    },
    listActiveSessions: async () => {
      const read = options();
      const { queryFn } = read;
      return queryFn === skipToken
        ? { sessions: [] }
        : queryClient.query({
            ...read,
            queryFn,
            staleTime: 5000,
            retry: false,
            networkMode: 'always',
          });
    },
  };
}
