'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

type CursorPage<TEntry> = {
  entries: TEntry[];
  cursor: string | null;
  hasMore: boolean;
};

type ExtraPagesState<TEntry> = {
  generation: number;
  entries: TEntry[];
  cursor: string | null;
  hasMore: boolean;
};

type GenerationState = {
  resetKey: unknown;
  hasData: boolean;
  generation: number;
};

/**
 * Manages cursor-based pagination state on top of an initial react-query page.
 *
 * Handles the reset-on-key-change, initial-data sync, and "load more" append
 * logic that would otherwise be copy-pasted across every detail page.
 */
export function useCursorPagination<TEntry>({
  initialData,
  fetchMore,
  resetKey,
}: {
  /** The first page returned by useQuery (pass `query.data`). */
  initialData: CursorPage<TEntry> | undefined;
  /** Fetch the next page given a cursor string. */
  fetchMore: (cursor: string) => Promise<CursorPage<TEntry>>;
  /** When this value changes, all pagination state resets (e.g. a subscription id). */
  resetKey: unknown;
}) {
  const [generationState, setGenerationState] = useState<GenerationState>(() => ({
    resetKey,
    hasData: initialData !== undefined,
    generation: 0,
  }));
  const inFlightGenerationRef = useRef<number | null>(null);
  const [extraPages, setExtraPages] = useState<ExtraPagesState<TEntry> | null>(null);
  const [loadingGeneration, setLoadingGeneration] = useState<number | null>(null);

  // Advance the generation when the key changes or the first page disappears.
  // Dropping to `undefined` invalidates appended pages and any in-flight
  // request so data returning for the same key starts clean instead of
  // reviving a stale cursor. Committed state keeps an abandoned concurrent
  // render from invalidating the current key's pages.
  const hasData = initialData !== undefined;
  let generation = generationState.generation;
  if (!Object.is(generationState.resetKey, resetKey) || generationState.hasData !== hasData) {
    generation = generationState.generation + 1;
    setGenerationState({ resetKey, hasData, generation });
  }

  const generationRef = useRef(generation);
  useIsomorphicLayoutEffect(() => {
    generationRef.current = generation;
    if (inFlightGenerationRef.current !== null && inFlightGenerationRef.current !== generation) {
      inFlightGenerationRef.current = null;
    }
  }, [generation]);

  // Deriving visibility from the generation keeps old pages from leaking back
  // into view (including A -> B -> A transitions) without mirroring the first
  // page into local state.
  const extra = initialData && extraPages?.generation === generation ? extraPages : null;

  const entries = initialData
    ? extra
      ? [...initialData.entries, ...extra.entries]
      : initialData.entries
    : [];
  const cursor = initialData ? (extra ? extra.cursor : initialData.cursor) : null;
  const hasMore = initialData ? (extra ? extra.hasMore : initialData.hasMore) : false;
  const isLoadingMore = hasData && loadingGeneration === generation;

  const loadMore = useCallback(async () => {
    // A callback captured for a previous resetKey must not act under the new
    // key's generation, even if it runs after commit.
    if (generationRef.current !== generation || !cursor) return;
    if (inFlightGenerationRef.current === generation) return;
    inFlightGenerationRef.current = generation;
    setLoadingGeneration(generation);
    try {
      const result = await fetchMore(cursor);
      if (generationRef.current !== generation) return;
      setExtraPages(current => {
        const base = current?.generation === generation ? current.entries : [];
        return {
          generation,
          entries: [...base, ...result.entries],
          cursor: result.cursor,
          hasMore: result.hasMore,
        };
      });
    } catch (error) {
      if (generationRef.current !== generation) return;
      throw error;
    } finally {
      if (generationRef.current === generation) {
        inFlightGenerationRef.current = null;
        setLoadingGeneration(current => (current === generation ? null : current));
      }
    }
  }, [generation, cursor, fetchMore]);

  return { entries, hasMore, isLoadingMore, loadMore } as const;
}
