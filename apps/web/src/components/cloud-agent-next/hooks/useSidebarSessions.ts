import { useCallback, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import {
  sidebarListInput,
  sidebarUpdatedSince,
  sidebarUserQueryKey,
  sidebarWorkspaceListInput,
} from './sidebar-queries';
import { sidebarQueryInput } from './sidebar-query-scope';
import { useWorkspaceSummaries } from './useWorkspaceSummaries';
import { useStandaloneSessions, type SidebarSearchInput } from './useStandaloneSessions';
import { useSidebarLiveUpdates } from './useSidebarLiveUpdates';
import { workspaceRowToSidebarDetails } from './sidebar-workspace-model';

export * from './sidebar-session-model';
export { groupSidebarWorkspaces, workspaceRowToSidebarDetails } from './sidebar-workspace-model';
export {
  nextPrLinkVerification,
  PR_LINK_ATTEMPT_HISTORY_LIMIT,
  recordPrLinkVerificationAttempt,
  shouldRetryPrLinkVerification,
} from './useStandaloneSessions';

type UseSidebarSessionsOptions = {
  organizationId?: string | null;
  userId?: string;
  updatedSince?: string;
  searchQuery?: string;
  createdOnPlatform?: string | string[];
  gitUrl?: string | string[];
};

export function useSidebarSessions(options: UseSidebarSessionsOptions = {}) {
  const { organizationId = null, userId, searchQuery = '', createdOnPlatform, gitUrl } = options;
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [updatedSince] = useState(() => options.updatedSince ?? sidebarUpdatedSince(new Date()));
  const workspaceListInput = useMemo(
    () =>
      sidebarWorkspaceListInput({ organizationId, createdOnPlatform, gitUrl, search: searchQuery }),
    [organizationId, createdOnPlatform, gitUrl, searchQuery]
  );
  const listInput = useMemo(
    () => sidebarListInput({ updatedSince, organizationId, createdOnPlatform, gitUrl }),
    [updatedSince, organizationId, createdOnPlatform, gitUrl]
  );
  const searchInput = useMemo<SidebarSearchInput>(
    () => ({ search_string: searchQuery, organizationId, createdOnPlatform, gitUrl }),
    [searchQuery, organizationId, createdOnPlatform, gitUrl]
  );
  const isSearchActive = Boolean(searchQuery.trim());
  const invalidateSessions = useCallback(
    (includeWorkspaces: boolean) => {
      const scoped = (filter: { queryKey: readonly unknown[] }) =>
        userId === undefined
          ? filter
          : { ...filter, queryKey: sidebarUserQueryKey(filter.queryKey, userId) };
      void queryClient.invalidateQueries(scoped(trpc.cliSessionsV2.list.queryFilter(listInput)));
      void queryClient.invalidateQueries(
        scoped(trpc.cliSessionsV2.search.queryFilter(searchInput))
      );
      if (!includeWorkspaces) return;
      void queryClient.invalidateQueries(
        scoped(trpc.cliSessionsV2.listWorkspaces.infiniteQueryFilter(workspaceListInput))
      );
      const matchesScope = (queryKey: readonly unknown[]) => {
        const input = sidebarQueryInput(queryKey);
        return !!input && input.organizationId === organizationId && input.userId === userId;
      };
      void queryClient.invalidateQueries({
        ...trpc.cliSessionsV2.workspaceSummaries.pathFilter(),
        predicate: query => matchesScope(query.queryKey),
      });
      void queryClient.invalidateQueries({
        ...trpc.cliSessionsV2.workspaceChats.pathFilter(),
        predicate: query => matchesScope(query.queryKey),
      });
    },
    [listInput, organizationId, queryClient, searchInput, trpc, userId, workspaceListInput]
  );
  const refetchSessions = useCallback(() => {
    invalidateSessions(true);
  }, [invalidateSessions]);
  const handlePrChanged = useCallback(
    ({ hasWorkspace }: { hasWorkspace: boolean }) => {
      invalidateSessions(hasWorkspace);
    },
    [invalidateSessions]
  );
  const workspaces = useWorkspaceSummaries(workspaceListInput, userId);
  const standalone = useStandaloneSessions({
    listInput,
    searchInput,
    isSearchActive,
    onPrChanged: handlePrChanged,
    userId,
  });
  useSidebarLiveUpdates({
    organizationId,
    userId,
    workspaceListInput,
    listInput,
    searchInput,
    isSearchActive,
    workspaces: workspaces.workspaces,
  });
  const worktreeDetails = useMemo(
    () =>
      Object.fromEntries(
        workspaces.workspaces.map(row => [row.worktreeId, workspaceRowToSidebarDetails(row)])
      ),
    [workspaces.workspaces]
  );
  return {
    sessions: standalone.sessions,
    cachedSessions: standalone.standaloneSessions,
    worktreeDetails,
    workspaceRows: workspaces.workspaces,
    workspaceOrder: workspaces.workspaceOrder,
    destinationTotals: workspaces.destinationTotals,
    isLoading: standalone.isLoading || (!isSearchActive && workspaces.isLoading),
    isSearching: isSearchActive && (standalone.isFetching || workspaces.isFetching),
    workspaceError: workspaces.isError,
    retryWorkspaces: () => {
      void workspaces.refetch();
    },
    hasMoreWorkspaces: workspaces.hasNextPage,
    isLoadingMoreWorkspaces: workspaces.isFetchingNextPage,
    loadMoreWorkspaces: () => {
      void workspaces.fetchNextPage();
    },
    refetchSessions,
  };
}
