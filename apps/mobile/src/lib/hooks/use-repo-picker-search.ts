import { useCallback, useEffect, useRef, useState } from 'react';

import {
  createDefaultSearchTimer,
  createSessionSearchController,
  SEARCH_DEBOUNCE_MS,
  type SessionSearchController,
} from '@/components/agents/session-search-state';

export type RepoPickerSearch = Readonly<{
  /** The text currently shown in the search field. */
  search: string;
  /** The trimmed query committed after the debounce. */
  query: string;
  onSearchChange: (text: string) => void;
  reset: () => void;
}>;

/**
 * Debounces a repository picker's search before it reaches the query key, and
 * clears both the field state and any pending commit once the sheet closes.
 */
export function useRepoPickerSearch(
  open: boolean,
  delayMs: number = SEARCH_DEBOUNCE_MS
): RepoPickerSearch {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const controllerRef = useRef<SessionSearchController | null>(null);
  controllerRef.current ??= createSessionSearchController({
    timer: createDefaultSearchTimer(),
    delayMs,
    commitSearchQuery: setQuery,
  });

  const reset = useCallback(() => {
    controllerRef.current?.clearSearchOnly();
    setSearch('');
    setQuery('');
  }, []);

  const onSearchChange = useCallback((text: string) => {
    setSearch(text);
    controllerRef.current?.scheduleSearch(text);
  }, []);

  useEffect(() => {
    if (!open) {
      reset();
    }
  }, [open, reset]);

  useEffect(() => () => controllerRef.current?.dispose(), []);

  return { search, query, onSearchChange, reset };
}
