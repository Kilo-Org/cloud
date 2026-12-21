import { skipToken, type QueryClient } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import type { TRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';
import { useBrowserStatus, useUtsBrowserStatus } from '@/components/auth/UtsSessionProvider';
import { useBrowserSessionMode } from '@/lib/auth/browser-sign-out';
import { sidebarUserQueryKey } from './hooks/sidebar-queries';

type ActiveSessionsTrpc = Pick<TRPCOptionsProxy<RootRouter>, 'activeSessions'>;
type ActiveSessionsData = inferRouterOutputs<RootRouter>['activeSessions']['list'];

export function useActiveSessionsBrowserFamily() {
  const mode = useBrowserSessionMode();
  const browser = useUtsBrowserStatus();
  const status = useBrowserStatus();
  if (mode === 'unresolved' || status !== 'authenticated') return null;
  return browser?.family ?? (mode === 'nextauth' ? 'nextauth' : null);
}

export function activeSessionsListOptions(
  trpc: ActiveSessionsTrpc,
  scope: { organizationId?: string; tenant?: string | null; userId?: string },
  skipBatch = false
) {
  const { organizationId, tenant, userId } = scope;
  const input =
    organizationId !== undefined && tenant !== organizationId
      ? skipToken
      : tenant === undefined
        ? undefined
        : { organizationId: tenant };
  const options = trpc.activeSessions.list.queryOptions(input, {
    trpc: skipBatch ? { context: { skipBatch: true } } : undefined,
  });
  return {
    ...options,
    queryKey: sidebarUserQueryKey(options.queryKey, userId),
  };
}

export function activeSessionsForResolution(
  trpc: ActiveSessionsTrpc,
  queryClient: QueryClient,
  organizationId: string | undefined,
  readTenant: () => string | undefined,
  userId?: string
) {
  const options = () =>
    activeSessionsListOptions(trpc, { organizationId, tenant: readTenant(), userId }, true);
  return {
    readCachedActiveSessions: () => {
      const read = options();
      return read.queryFn === skipToken
        ? []
        : (queryClient.getQueryData<ActiveSessionsData>(read.queryKey)?.sessions ?? []);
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
