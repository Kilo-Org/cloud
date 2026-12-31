// Shared fetch-to-completion lifecycle for all mounted views of the same PR
// file-list query. The Files tab and file-navigator read the same React Query
// cache entry, so their progress, failure, and single-run admission live in one
// store keyed by that canonical query key. Subscribers keep the key's entry
// alive; the last unmount resets it and invalidates any pending run.

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import { PR_REVIEW_MAX_PAGES } from '@/lib/pr-review/diff/pr-review-file-types';
import { createSurfaceFeedbackStore, type SurfaceFeedback } from '@/lib/surface-feedback';

export type PageRunFailure = { readonly kind: 'load-all-failed'; readonly at: number };

export type FetchToCompletionResult = {
  run: (signal?: AbortSignal) => Promise<void>;
  loadedFiles: number;
  totalFiles: number | null;
  feedback: SurfaceFeedback<PageRunFailure>;
  failure: PageRunFailure | null;
};

type QueryPage = { readonly files: readonly unknown[] };
type QueryData = { readonly pages: readonly QueryPage[] };

type FetchNextPageResult = {
  readonly data: QueryData | undefined;
  readonly dataUpdatedAt: number;
  readonly error: unknown;
  readonly hasNextPage: boolean;
};

export type FetchToCompletionQuery = {
  readonly isFetching: boolean;
  readonly hasNextPage: boolean;
  readonly data: QueryData | undefined;
  readonly dataUpdatedAt: number;
  readonly fetchNextPage: () => Promise<FetchNextPageResult>;
};

type QuerySource = { current: FetchToCompletionQuery };

const feedbackStore = createSurfaceFeedbackStore<string, PageRunFailure>();
const IDLE_DEFAULT: SurfaceFeedback<PageRunFailure> = { status: 'idle' };
const subscribers = new Map<string, number>();
const querySources = new Map<string, Set<QuerySource>>();

function currentQuery(queryKey: string): FetchToCompletionQuery | undefined {
  const sources = querySources.get(queryKey);
  if (!sources) {
    return undefined;
  }
  let latest: FetchToCompletionQuery | undefined = undefined;
  for (const source of sources) {
    latest = source.current;
  }
  return latest;
}

function subscribeKey(queryKey: string, listener: () => void): () => void {
  const unsubscribeStore = feedbackStore.subscribe(listener);
  subscribers.set(queryKey, (subscribers.get(queryKey) ?? 0) + 1);
  return () => {
    unsubscribeStore();
    const remaining = (subscribers.get(queryKey) ?? 1) - 1;
    if (remaining > 0) {
      subscribers.set(queryKey, remaining);
      return;
    }
    subscribers.delete(queryKey);
    querySources.delete(queryKey);
    feedbackStore.reset(queryKey);
  };
}

function registerQuerySource(queryKey: string, source: QuerySource): () => void {
  let sources = querySources.get(queryKey);
  if (!sources) {
    sources = new Set();
    querySources.set(queryKey, sources);
  }
  sources.add(source);
  return () => {
    const current = querySources.get(queryKey);
    if (!current) {
      return;
    }
    current.delete(source);
    if (current.size === 0) {
      querySources.delete(queryKey);
    }
  };
}

function getSnapshot() {
  return feedbackStore.getSnapshot();
}

/**
 * Drives the shared infinite list query to completion. `files` is the
 * deduplicated list from `usePrReviewFileListQuery`, so progress counts what
 * the views render rather than summing raw page lengths.
 */
export function useFetchToCompletion(
  query: FetchToCompletionQuery,
  queryKey: string,
  list: {
    readonly files: readonly { readonly path: string }[];
    readonly totalFiles: number | null;
  }
): FetchToCompletionResult {
  const { files, totalFiles } = list;
  // Keep one source per query key: when the key changes mid-render, the
  // previous key must keep resolving to its own query until its cleanup runs.
  const sourceRef = useRef<{ queryKey: string; source: QuerySource } | null>(null);
  if (sourceRef.current === null || sourceRef.current.queryKey !== queryKey) {
    sourceRef.current = { queryKey, source: { current: query } };
  } else {
    sourceRef.current.source.current = query;
  }
  const source = sourceRef.current.source;

  const subscribe = useMemo(
    () => (listener: () => void) => subscribeKey(queryKey, listener),
    [queryKey]
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  const feedback = snapshot.states.get(queryKey) ?? IDLE_DEFAULT;
  const failure = feedback.status === 'failed' ? feedback.failure : null;

  useEffect(() => registerQuerySource(queryKey, source), [queryKey, source]);

  const run = useCallback(
    async (signal?: AbortSignal) => {
      const initial = currentQuery(queryKey);
      if (
        signal?.aborted ||
        !initial ||
        initial.isFetching ||
        !initial.hasNextPage ||
        (initial.data?.pages.length ?? 0) >= PR_REVIEW_MAX_PAGES
      ) {
        return;
      }
      const attempt = feedbackStore.begin(queryKey);
      if (attempt === null) {
        return;
      }
      let at = initial.dataUpdatedAt;
      let pagesLoaded = initial.data?.pages.length ?? 0;
      let hasNextPage: boolean = initial.hasNextPage;
      try {
        while (hasNextPage && pagesLoaded < PR_REVIEW_MAX_PAGES) {
          const current = currentQuery(queryKey);
          if (signal?.aborted || !attempt.owns()) {
            attempt.abandon();
            return;
          }
          if (!current) {
            attempt.abandon();
            return;
          }
          // eslint-disable-next-line no-await-in-loop -- sequential cursor pagination
          const result = await current.fetchNextPage();
          at = result.dataUpdatedAt;
          pagesLoaded = Math.max(pagesLoaded + 1, result.data?.pages.length ?? 0);
          hasNextPage = result.hasNextPage;
          if (signal?.aborted || !attempt.owns()) {
            attempt.abandon();
            return;
          }
          if (result.error) {
            throw result.error instanceof Error
              ? result.error
              : new Error('Failed to load next page');
          }
          if (!result.data) {
            break;
          }
        }
        attempt.succeed();
      } catch {
        if (signal?.aborted || !attempt.owns()) {
          attempt.abandon();
          return;
        }
        attempt.fail({ kind: 'load-all-failed', at });
      }
    },
    [queryKey]
  );

  // A page that landed after the failure makes it false for every subscriber.
  useEffect(() => {
    if (failure === null) {
      return;
    }
    feedbackStore.clearWhere(queryKey, f => query.dataUpdatedAt > f.at);
  }, [failure, query.dataUpdatedAt, queryKey]);

  return {
    run,
    loadedFiles: files.length,
    totalFiles,
    feedback,
    failure,
  };
}
