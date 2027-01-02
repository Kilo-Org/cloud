import { useCallback, useMemo } from 'react';

import { mergeProjectOptions } from '@/components/agents/platform-filter-rows';
import {
  expandPlatformFilter,
  normalisePlatformSelection,
  type SessionSection,
} from '@/components/agents/session-list-helpers';
import { selectSessionListLoadState } from '@/components/agents/session-list-loading';
import { selectEffectiveSearchQuery } from '@/components/agents/session-list-search-busy';
import { SESSION_LIST_SORT } from '@/lib/agent-session-sort';
import {
  useAgentSessions,
  useAgentSessionSearch,
  useRecentAgentRepositories,
} from '@/lib/hooks/use-agent-sessions';

export function useAgentSessionListData(options: {
  organizationId: string | null;
  platformFilter: string[];
  projectFilter: string[];
  ready: boolean;
  searchQuery: string;
}) {
  const { organizationId, platformFilter, projectFilter, ready, searchQuery } = options;
  const sortBy = SESSION_LIST_SORT;
  const createdOnPlatform = useMemo(() => {
    if (platformFilter.length === 0) {
      return undefined;
    }
    // Collapse a persisted variant into its bucket first, so the history query
    // covers the raw platforms of the single row the sheet checks.
    return expandPlatformFilter(normalisePlatformSelection(platformFilter));
  }, [platformFilter]);
  const gitUrl = useMemo(
    () => (projectFilter.length > 0 ? projectFilter : undefined),
    [projectFilter]
  );
  const {
    storedSessions,
    activeSessionIds,
    dateGroups,
    timeZone,
    activeIsError,
    storedIsError,
    storedIsPending,
    storedIsPaused,
    storedFetchedSinceMount,
    hasNextPage,
    storedAtRetentionBound,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
    refetch,
    refetchStored,
  } = useAgentSessions({
    createdOnPlatform,
    gitUrl,
    organizationId,
    enabled: ready,
    sortBy,
    // The history screen drives focus and app-foreground refresh through the
    // AppState 'active' listener and the wrapped `handleRefetch`, so the stored
    // query opts out of React Query's native window-focus refetch (Home and the
    // Share Gate keep the native default through `buildStoredSessionsQueryOptions`).
    refetchOnWindowFocus: false,
  });
  const isSearching = searchQuery.length > 0;
  const search = useAgentSessionSearch({
    searchQuery,
    createdOnPlatform,
    gitUrl,
    organizationId,
    enabled: ready && isSearching,
    sortBy,
  });
  const { data: recentRepositories } = useRecentAgentRepositories({
    organizationId,
    enabled: ready,
  });
  // The shared load-state selector is the sole classifier for the active
  // read's loading and paused flags: a paused read with no page of its own
  // (`isPending`) owns the offline surface with a retry, while a paused
  // refetch over an answer already delivered stays neither loading nor paused
  // so the delivered answer (empty or not) keeps rendering.
  const { isLoading: contentIsLoading, isPaused: contentIsPaused } = selectSessionListLoadState({
    ready,
    isSearching,
    searchIsPending: search.isPending,
    searchIsPaused: search.isPaused,
    storedIsPending,
    storedIsPaused,
  });
  const handlePausedRetry = useCallback(() => {
    // Fire-and-forget: a paused refetch settles only after reconnect, so the
    // caller must not hold a busy state across it.
    void (isSearching ? search.refetch() : refetch());
  }, [isSearching, refetch, search]);
  const contentIsError = isSearching ? search.isError : storedIsError;
  const handleRetry = useCallback(async () => {
    if (!isSearching) {
      await refetch();
      return;
    }
    if (activeIsError) {
      await Promise.all([search.refetch(), refetch()]);
      return;
    }
    await search.refetch();
  }, [activeIsError, isSearching, refetch, search]);
  const handleRefetch = useCallback(async () => {
    if (isSearching) {
      await search.refetch();
      return;
    }
    await refetchStored();
  }, [isSearching, refetchStored, search]);
  const effectiveSearchQuery = selectEffectiveSearchQuery({
    isSearching,
    isPending: search.isPending,
    searchQuery,
  });

  // The footer describes the list actually rendered, so the bound follows
  // `paging`: the search list while a committed search is effective, the
  // stored history otherwise.
  const isRetentionLimited = effectiveSearchQuery
    ? search.isRetentionLimited
    : storedAtRetentionBound;

  const paging = useMemo(
    () =>
      effectiveSearchQuery
        ? {
            hasNextPage: search.hasNextPage,
            isFetchingNextPage: search.isFetchingNextPage,
            isFetchNextPageError: search.isFetchNextPageError,
            isPlaceholderData: search.isPlaceholderData,
            fetchNextPage: search.fetchNextPage,
          }
        : {
            hasNextPage,
            isFetchingNextPage,
            isFetchNextPageError,
            isPlaceholderData: false,
            fetchNextPage,
          },
    [
      effectiveSearchQuery,
      hasNextPage,
      isFetchingNextPage,
      isFetchNextPageError,
      fetchNextPage,
      search.hasNextPage,
      search.isFetchingNextPage,
      search.isFetchNextPageError,
      search.isPlaceholderData,
      search.fetchNextPage,
    ]
  );
  const sections = useMemo<SessionSection[]>(() => {
    const storedGroups = effectiveSearchQuery ? search.dateGroups : dateGroups;
    // The zone of the source that produced these groups: the rows under a
    // heading are handed the same zone that heading was grouped in.
    const groupedIn = effectiveSearchQuery ? search.timeZone : timeZone;
    return storedGroups.map(group => ({
      title: group.label,
      data: group.sessions,
      timeZone: groupedIn,
      todayIndex: group.todayIndex,
    }));
  }, [dateGroups, effectiveSearchQuery, search.dateGroups, search.timeZone, timeZone]);
  const projectOptions = useMemo(
    () =>
      mergeProjectOptions({
        recentProjects: recentRepositories?.repositories.map(project => project.gitUrl) ?? [],
        sessionGitUrls: sections.flatMap(section => section.data.map(row => row.git_url)),
        selectedProjects: projectFilter,
      }),
    [projectFilter, recentRepositories?.repositories, sections]
  );

  return {
    storedSessions,
    activeSessionIds,
    storedFetchedSinceMount,
    paging,
    isRetentionLimited,
    refetch,
    handleRetry,
    handleRefetch,
    handlePausedRetry,
    isSearching,
    search,
    projectOptions,
    contentIsError,
    contentIsLoading,
    contentIsPaused,
    sections,
  };
}
