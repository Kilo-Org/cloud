import { useCallback, useDeferredValue, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { type TextInput } from 'react-native';

import {
  buildLiveFilterOptions,
  filterLiveSessions,
  type LiveFilterOptions,
  type LiveFilterSession,
  liveSessionPlatformBucket,
} from '@/components/agents/live-session-filters';
import { usePersistedAgentSessionFilters } from '@/lib/hooks/use-persisted-agent-session-filters';
import { LIVE_SESSION_FILTERS_KEY } from '@/lib/storage-keys';

const EMPTY_LIVE_FILTER_OPTIONS: LiveFilterOptions = {
  projectOptions: [],
  platformOptions: [],
};

/**
 * Everything that narrows the live sessions list: the persisted repository and
 * origin filters plus the in-memory search. The whole live set is already
 * loaded, so this filters locally — no refetch, and search needs no debounce.
 */
export function useLiveSessionQuery<T extends LiveFilterSession>(
  sessions: T[],
  { filterSheetOpen = false }: { filterSheetOpen?: boolean } = {}
) {
  const { platformFilter, projectFilter, activeFilterCount, hasLoaded, setFilters, clearFilters } =
    usePersistedAgentSessionFilters(LIVE_SESSION_FILTERS_KEY);

  // Uncontrolled search input (iOS TextInput rule): the text lives in the
  // input, this state only drives the match and the in-field X.
  const searchInputRef = useRef<TextInput>(null);
  const [searchQuery, setSearchQuery] = useState('');
  // The input stays urgent; the list filters only the settled query so a
  // typing burst does not re-filter and allocate every live row per keystroke.
  const deferredSearchQuery = useDeferredValue(searchQuery);

  const handleClearSearch = useCallback(() => {
    searchInputRef.current?.clear();
    searchInputRef.current?.blur();
    setSearchQuery('');
  }, []);

  // Options are only painted by the filter sheet. Avoid rebuilding them on
  // every heartbeat while it is closed, and keep the last committed set in
  // state so the dismissal animation never flashes empty rows. Layout effects
  // commit synchronously with the open render, so an open-then-close in the
  // same turn cannot read a stale set, and a discarded render never writes it.
  const openOptions = useMemo(
    () => (filterSheetOpen ? buildLiveFilterOptions(sessions) : null),
    [filterSheetOpen, sessions]
  );
  const [lastCommittedOptions, setLastCommittedOptions] =
    useState<LiveFilterOptions>(EMPTY_LIVE_FILTER_OPTIONS);
  useLayoutEffect(() => {
    if (openOptions !== null && openOptions !== lastCommittedOptions) {
      setLastCommittedOptions(openOptions);
    }
  }, [openOptions, lastCommittedOptions]);
  const options = openOptions ?? lastCommittedOptions;
  const hasFilterableSessions = useMemo(
    () =>
      sessions.some(
        session =>
          Boolean(session.gitUrl) || liveSessionPlatformBucket(session.createdOnPlatform) !== null
      ),
    [sessions]
  );
  const visibleSessions = useMemo(
    () =>
      filterLiveSessions(sessions, {
        platformFilter,
        projectFilter,
        searchQuery: deferredSearchQuery,
      }),
    [sessions, platformFilter, projectFilter, deferredSearchQuery]
  );

  return {
    platformFilter,
    projectFilter,
    activeFilterCount,
    /** False until the stored record resolves — the screen must not paint the
     * list before then, or persisted filters would drop rows after the fact. */
    hasLoaded,
    options,
    visibleSessions,
    searchInputRef,
    searchQuery,
    isSearching: deferredSearchQuery.trim().length > 0,
    /** True when there is anything to pick, or a pick to undo. */
    canFilter: activeFilterCount > 0 || hasFilterableSessions,
    handleSearchChange: setSearchQuery,
    handleApplyFilters: setFilters,
    handleClearSearch,
    handleClearFilters: clearFilters,
  };
}
