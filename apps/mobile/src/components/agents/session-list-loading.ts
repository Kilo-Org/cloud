/**
 * Loading decision shared by the stored session-list surfaces (the history
 * screen and any other surface that renders the same stored rows).
 *
 * React Query v5's `isLoading` is `isPending && isFetching`, so it is false on
 * the first render — the observer has not started the fetch yet — and while a
 * query is paused (offline). The body surfaces gate their empty/error states on
 * this flag, so keying "no data yet" off `isFetching` lets a cold open paint
 * "No past sessions" for a frame before the request settles.
 *
 * `isPending` stays true until the query settles (success or error), which is
 * exactly the "keep showing skeletons until the request settles" contract. It
 * is false as soon as any page is cached, so a background refetch never blanks
 * out rows that are already rendered.
 *
 * A paused read (offline, no page of its own cached) is unresolved rather than
 * loading: it will not settle until the network returns, so it is not a
 * skeleton state — the body offers the offline state with a retry instead.
 */
export function selectSessionListLoadState(input: {
  /** Query inputs (org, persisted filters, identity) have resolved. */
  ready: boolean;
  isSearching: boolean;
  /** `search.isPending` — no search result cached yet. */
  searchIsPending: boolean;
  /** `stored.isPending` — no stored page cached yet. */
  storedIsPending: boolean;
  /** `search.isPaused` — the search is paused with no cached page of its own. */
  searchIsPaused: boolean;
  /** `stored.isPaused` — the stored read is paused with no cached page. */
  storedIsPaused: boolean;
}) {
  if (!input.ready) {
    return { isLoading: true, isPaused: false };
  }
  const isPending = input.isSearching ? input.searchIsPending : input.storedIsPending;
  const queryIsPaused = input.isSearching ? input.searchIsPaused : input.storedIsPaused;
  // A paused read is unresolved, not loading: once the network returns it
  // settles, so it owns the offline surface instead of endless skeletons.
  // Settled or cached queries (not pending) are neither loading nor paused,
  // even when a background refetch is paused.
  const isPaused = isPending && queryIsPaused;
  return { isLoading: isPending && !isPaused, isPaused };
}
