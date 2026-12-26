import { describe, expect, it } from 'vitest';

import { selectSessionListContentSurface } from './session-list-content-surface';
import { selectSessionListLoadState } from './session-list-loading';

function loadState(overrides: Partial<Parameters<typeof selectSessionListLoadState>[0]> = {}) {
  return selectSessionListLoadState({
    ready: true,
    isSearching: false,
    searchIsPending: false,
    storedIsPending: false,
    searchIsPaused: false,
    storedIsPaused: false,
    ...overrides,
  });
}

describe('selectSessionListLoadState', () => {
  describe('cold open — first render before the request settles', () => {
    it('treats the very first render as loading, not a settled empty list', () => {
      // React Query v5 reports isLoading/isFetching false until the observer
      // starts the fetch; only isPending is true. The surface must show
      // skeletons, never the empty state, on this frame.
      expect(loadState({ storedIsPending: true })).toEqual({
        isLoading: true,
        isPaused: false,
      });
    });

    it('stays loading until the query inputs resolve', () => {
      expect(loadState({ ready: false, storedIsPending: true })).toEqual({
        isLoading: true,
        isPaused: false,
      });
      expect(loadState({ ready: false, storedIsPending: false })).toEqual({
        isLoading: true,
        isPaused: false,
      });
    });

    it('treats a pending search on the first render as loading', () => {
      expect(loadState({ isSearching: true, searchIsPending: true })).toEqual({
        isLoading: true,
        isPaused: false,
      });
    });
  });

  describe('after load', () => {
    it('is neither loading nor paused once the stored query settles with no rows', () => {
      expect(loadState()).toEqual({ isLoading: false, isPaused: false });
    });

    it('a paused search is unresolved, paused only, not loading', () => {
      // Offline with no cached search page: the read will not settle until the
      // network returns, so skeletons here would never land. The body shows the
      // offline state with a retry instead.
      expect(
        loadState({
          isSearching: true,
          searchIsPending: true,
          searchIsPaused: true,
        })
      ).toEqual({ isLoading: false, isPaused: true });
    });

    it('a paused stored read is unresolved, paused only, not loading', () => {
      expect(loadState({ storedIsPending: true, storedIsPaused: true })).toEqual({
        isLoading: false,
        isPaused: true,
      });
    });

    it('a paused background refetch over a delivered answer is neither loading nor paused', () => {
      expect(loadState({ storedIsPending: false, storedIsPaused: true })).toEqual({
        isLoading: false,
        isPaused: false,
      });
      expect(
        loadState({
          isSearching: true,
          searchIsPending: false,
          searchIsPaused: true,
          storedIsPending: false,
        })
      ).toEqual({ isLoading: false, isPaused: false });
    });

    it('stops loading when a search settles with no matches', () => {
      expect(loadState({ isSearching: true })).toEqual({ isLoading: false, isPaused: false });
    });

    it('reads the search flag, not the stored flag, while searching', () => {
      expect(
        loadState({
          isSearching: true,
          searchIsPending: false,
          storedIsPending: true,
          storedIsPaused: true,
        })
      ).toEqual({ isLoading: false, isPaused: false });
      expect(
        loadState({
          isSearching: false,
          searchIsPending: true,
          searchIsPaused: true,
          storedIsPending: false,
        })
      ).toEqual({ isLoading: false, isPaused: false });
    });

    it('never reports loading and paused simultaneously', () => {
      const cases = [
        loadState({ storedIsPending: true }),
        loadState({ storedIsPending: true, storedIsPaused: true }),
        loadState({ isSearching: true, searchIsPending: true, searchIsPaused: true }),
        loadState({ ready: false, storedIsPending: true, storedIsPaused: true }),
        loadState(),
      ];
      for (const state of cases) {
        expect(state.isLoading && state.isPaused).toBe(false);
      }
    });
  });

  // Ties the load-state decision to the body-surface decision: the combination
  // is what the screen actually renders, and it is where the flash came from.
  describe('cold-open body-surface decision', () => {
    const surfaceInput = {
      isError: false,
      isRetrying: false,
      hasAnySessions: false,
      hasHistoryContent: false,
      // No active query and no rows delivered by this mount: the branch's
      // extended surface input. Required by `selectSessionListContentSurface`
      // after the FlashList merge.
      hasActiveQuery: false,
      hasFreshHistory: false,
    };

    it('selects skeletons, never the history-empty surface, before the request settles', () => {
      const { isLoading, isPaused } = loadState({ storedIsPending: true });
      expect(selectSessionListContentSurface({ isLoading, isPaused, ...surfaceInput })).toEqual({
        // The FlashList branch renamed the body kind from `section-list` to
        // `session-list`; keep main's cold-open assertion against the new kind.
        kind: 'session-list',
        listEmpty: 'loading-skeletons',
      });
    });

    it('selects the history-empty surface only after the request settles', () => {
      const { isLoading, isPaused } = loadState();
      expect(selectSessionListContentSurface({ isLoading, isPaused, ...surfaceInput })).toEqual({
        kind: 'history-empty',
      });
    });

    it('selects the offline surface, never skeletons, for a paused search', () => {
      // Offline with no cached search page: the read is neither loading nor
      // errored and will not settle on its own, so the surface carries the
      // offline card with its own Retry.
      const { isLoading, isPaused } = loadState({
        isSearching: true,
        searchIsPending: true,
        searchIsPaused: true,
      });
      expect(selectSessionListContentSurface({ isLoading, isPaused, ...surfaceInput })).toEqual({
        kind: 'offline',
      });
    });

    it('selects the offline surface for a paused stored read', () => {
      const { isLoading, isPaused } = loadState({
        storedIsPending: true,
        storedIsPaused: true,
      });
      expect(selectSessionListContentSurface({ isLoading, isPaused, ...surfaceInput })).toEqual({
        kind: 'offline',
      });
    });
  });
});
